/**
 * 系统状态类宿主补全回归：Environment / ServiceState / AudioManager。
 *
 * 断言都落在真实状态上：路径拼接、ServiceState 的字段读写与 RIL/网络制式换算、
 * AudioManager 的每路音量、静音、铃声模式与音频焦点栈。
 */
import assert from 'node:assert/strict';
import { JavaVM } from '../src/runtime/vm.js';
import { registerFrameworkNativeClasses } from '../src/framework/registry.js';
import { JAVA_CORE_CLASSES, VIRTUAL_FS } from '../src/framework/java-core.js';
import { NativeClassDef } from '../src/runtime/class-registry.js';
import { View } from '../src/framework/view.js';
import { FrameLayout, LinearLayout, RadioGroup } from '../src/framework/layouts.js';
import { RadioButton, TextView } from '../src/framework/widgets.js';
import { LayoutInflater } from '../src/framework/layout-inflater.js';
import { MessageQueue } from '../src/framework/os.js';
import { floatBitsToNumber, numberToFloatBits } from '../src/runtime/values.js';
import { ANDROID_FRAMEWORK_COLORS } from '../src/framework/framework-colors.js';
import { ResourceTable } from '../src/res/arsc.js';

const vm = new JavaVM({});
registerFrameworkNativeClasses(vm);
for (const cls of Object.values(JAVA_CORE_CLASSES)) vm.registry.registerNative(cls);

const defOf = (descriptor) => vm.registry.resolve(descriptor).nativeDef;
const stat = (descriptor, key, args = []) => defOf(descriptor).staticMethods.get(key)(null, args, vm);
const call = (descriptor, key, self, args = []) => defOf(descriptor).methods.get(key)(self, args, vm);
const peerCall = (descriptor, key, self, args = []) => defOf(descriptor).methods.get(key)(self?.$peer ?? self, args, vm);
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

/* 23. StorageManager：卷/磁盘/记录模型、状态回调与 Parcelable */
const SM = 'Landroid/os/storage/StorageManager;';
const VI = 'Landroid/os/storage/VolumeInfo;';
const DI = 'Landroid/os/storage/DiskInfo;';
const REC = 'Landroid/os/storage/VolumeRecord;';
const storageService = vm.getSystemService('storage');

const volumeList = peerCall(SM, 'getVolumes()Ljava/util/List;', storageService);
assert.equal(volumeList.$peer.items.length, 3);
assert.equal(peerCall(SM, 'getDisks()Ljava/util/List;', storageService).$peer.items.length, 2);
assert.equal(peerCall(SM, 'getWritablePrivateVolumes()Ljava/util/List;', storageService).$peer.items.length, 1);
assert.equal(peerCall(SM, 'getVolumeRecords()Ljava/util/List;', storageService).$peer.items.length, 1);

const emulated = peerCall(SM, 'findVolumeById(Ljava/lang/String;)Landroid/os/storage/VolumeInfo;', storageService, ['emulated']);
assert.ok(emulated);
assert.equal(peerCall(VI, 'isPrimary()Z', emulated), 1);
assert.equal(peerCall(VI, 'getDescription()Ljava/lang/String;', emulated), 'Internal shared storage');
assert.equal(peerCall(VI, 'getState()I', emulated), 2);
assert.equal(filePath(peerCall(VI, 'getPath()Ljava/io/File;', emulated)), '/storage/emulated');
assert.equal(filePath(peerCall(VI, 'getPathForUser(I)Ljava/io/File;', emulated, [10])), '/storage/emulated/10');
assert.equal(peerCall(VI, 'isVisibleForUser(I)Z', emulated, [0]), 1);
assert.equal(peerCall(VI, 'isVisibleForUser(I)Z', emulated, [10]), 0);
assert.equal(peerCall(VI, 'isMountedWritable()Z', emulated), 1);

const sdcard = peerCall(SM, 'findVolumeByUuid(Ljava/lang/String;)Landroid/os/storage/VolumeInfo;', storageService, ['sdcard0']);
assert.ok(sdcard);
assert.equal(peerCall(VI, 'getType()I', sdcard), 0);
assert.equal(peerCall(VI, 'getNormalizedFsUuid()Ljava/lang/String;', sdcard), 'sdcard0');
assert.equal(peerCall(SM, 'findVolumeByQualifiedUuid(Ljava/lang/String;)Landroid/os/storage/VolumeInfo;', storageService, ['private']), peerCall(SM, 'findVolumeById(Ljava/lang/String;)Landroid/os/storage/VolumeInfo;', storageService, ['private']));
assert.equal(filePath(peerCall(SM, 'findPathForUuid(Ljava/lang/String;)Ljava/io/File;', storageService, ['emulated'])), '/storage/emulated');

const disk = peerCall(SM, 'findDiskById(Ljava/lang/String;)Landroid/os/storage/DiskInfo;', storageService, ['disk:1']);
assert.equal(peerCall(DI, 'isSd()Z', disk), 1);
assert.equal(peerCall(DI, 'isAdoptable()Z', disk), 1);
assert.equal(peerCall(DI, 'getShortDescription()Ljava/lang/String;', disk), 'SD card');
assert.equal(peerCall(SM, 'findDiskById(Ljava/lang/String;)Landroid/os/storage/DiskInfo;', storageService, ['disk:404']), null);

// StorageVolume 投影与字段
const projected = peerCall(VI, 'buildStorageVolume(Landroid/content/Context;IZ)Landroid/os/storage/StorageVolume;', emulated, [null, 0, false]);
const SV = 'Landroid/os/storage/StorageVolume;';
assert.equal(projected.$peer.path, '/storage/emulated/0');
assert.equal(peerCall(SV, 'getId()Ljava/lang/String;', projected), 'emulated:0');
assert.equal(peerCall(SV, 'getMediaStoreVolumeName()Ljava/lang/String;', projected), 'external_primary');
assert.equal(peerCall(SV, 'getDirectory()Ljava/io/File;', projected).$peer.path, '/storage/emulated/0');
assert.equal(peerCall(SV, 'getMaxFileSize()J', projected), 0n);
assert.equal(Number(peerCall(SV, 'describeContents()I', projected)), 0);

// 状态变更：StorageEventListener + StorageVolumeCallback 同步派发
const events = [];
peerCall(SM, 'registerStorageVolumeCallback(Ljava/util/concurrent/Executor;Landroid/os/storage/StorageManager$StorageVolumeCallback;)V',
  storageService, [null, { onVolumeStateChanged: (volume) => events.push(['callback', volume.$peer.path, volume.$peer.state]) }]);
peerCall(SM, 'registerListener(Landroid/os/storage/StorageEventListener;)V', storageService,
  [{ onVolumeStateChanged: (volume, oldState, newState) => events.push(['listener', volume.$peer.id, oldState, newState]) }]);
peerCall(SM, 'unmount(Ljava/lang/String;)V', storageService, ['public:1,1']);
assert.equal(peerCall(VI, 'getState()I', sdcard), 0);
peerCall(SM, 'mount(Ljava/lang/String;)V', storageService, ['public:1,1']);
assert.equal(peerCall(VI, 'getState()I', sdcard), 2);
assert.deepEqual(events, [
  ['listener', 'public:1,1', 2, 0],
  ['callback', '/storage/sdcard0', 'unmounted'],
  ['listener', 'public:1,1', 0, 2],
  ['callback', '/storage/sdcard0', 'mounted'],
]);
assert.throws(() => peerCall(SM, 'mount(Ljava/lang/String;)V', storageService, ['nope']), /Unknown volume/);

// 记录：昵称/初始化/休眠标记
const record = peerCall(SM, 'findRecordByUuid(Ljava/lang/String;)Landroid/os/storage/VolumeRecord;', storageService, ['sdcard0']);
assert.equal(peerCall(REC, 'isInited()Z', record), 1);
peerCall(SM, 'setVolumeNickname(Ljava/lang/String;Ljava/lang/String;)V', storageService, ['sdcard0', 'My SD']);
assert.equal(peerCall(REC, 'getNickname()Ljava/lang/String;', record), 'My SD');
assert.equal(peerCall(SM, 'getBestVolumeDescription(Landroid/os/storage/VolumeInfo;)Ljava/lang/String;', storageService, [sdcard]), 'My SD');
peerCall(SM, 'setVolumeSnoozed(Ljava/lang/String;Z)V', storageService, ['sdcard0', true]);
assert.equal(peerCall(REC, 'isSnoozed()Z', record), 1);
peerCall(SM, 'setVolumeSnoozed(Ljava/lang/String;Z)V', storageService, ['sdcard0', false]);
assert.equal(peerCall(REC, 'isSnoozed()Z', record), 0);

// 静态常量换算与设备加密状态
const uuid = stat(SM, 'convert(Ljava/lang/String;)Ljava/util/UUID;', ['primary_physical']);
assert.equal(uuid.$peer.text, '0f95a519-dae7-5abf-9519-fbd6209e05fd');
assert.equal(stat(SM, 'convert(Ljava/util/UUID;)Ljava/lang/String;', [uuid]), 'primary_physical');
const defaultUuid = stat(SM, 'convert(Ljava/lang/String;)Ljava/util/UUID;', [null]);
assert.equal(defaultUuid.$peer.text, '41217664-9172-527a-b3d5-edabb50a7d69');
assert.equal(stat(SM, 'convert(Ljava/util/UUID;)Ljava/lang/String;', [defaultUuid]), null);
assert.equal(stat(SM, 'convert(Ljava/lang/String;)Ljava/util/UUID;', ['1234-5678']).$peer.text,
  'fafafafa-fafa-5afa-8afa-fafa12345678');
assert.equal(stat(SM, 'isUserKeyUnlocked(I)Z', [0]), 1);
assert.equal(stat(SM, 'isUserKeyUnlocked(I)Z', [10]), 0);
assert.equal(stat(SM, 'isBlockEncrypted()Z'), 1);
assert.equal(stat(SM, 'isEncrypted()Z'), 1);
assert.equal(stat(SM, 'hasAdoptable()Z'), 0);
assert.equal(stat(SM, 'hasIsolatedStorage()Z'), 0);

// 主存储路径/容量与低存储阈值
const primaryPair = stat(SM, 'getPrimaryStoragePathAndSize()Landroid/util/Pair;');
assert.equal(primaryPair.$peer.first, '/storage/emulated/0');
assert.ok(primaryPair.$peer.second > 0n);
assert.ok(peerCall(SM, 'getPrimaryStorageSize()J', storageService) > 0n);
const lowBytes = peerCall(SM, 'getStorageLowBytes(Ljava/io/File;)J', storageService, [vm.makeFile('/storage/emulated/0')]);
const untilLow = peerCall(SM, 'getStorageBytesUntilLow(Ljava/io/File;)J', storageService, [vm.makeFile('/storage/emulated/0')]);
assert.ok(lowBytes > 0n);
assert.ok(untilLow > 0n);
assert.equal(peerCall(SM, 'getStorageFullBytes(Ljava/io/File;)J', storageService, [vm.makeFile('/storage/emulated/0')]), 1048576n);
assert.equal(peerCall(SM, 'getStorageCacheBytes(Ljava/io/File;I)J', storageService, [vm.makeFile('/storage/emulated/0'), 0]), 5368709120n);

// 代理 fd、配额目标与 App IO 阻塞状态
const proxy = peerCall(SM, 'openProxyFileDescriptor(ILandroid/os/ProxyFileDescriptorCallback;)Landroid/os/ParcelFileDescriptor;',
  storageService, [1, { onRead: () => 0 }]);
assert.ok(proxy.$peer.fd > 0);
assert.equal(peerCall(SM, 'getProxyFileDescriptorMountPointId()I', storageService), proxy.$peer.fd);
peerCall(SM, 'updateExternalStorageFileQuotaType(Ljava/io/File;I)V', storageService, [vm.makeFile('/storage/emulated/0/DCIM'), 1]);
const appUuid = stat(SM, 'convert(Ljava/lang/String;)Ljava/util/UUID;', ['a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d']);
peerCall(SM, 'notifyAppIoBlocked(Ljava/util/UUID;III)V', storageService, [appUuid, 10123, 5, 1]);
assert.equal(peerCall(SM, 'isAppIoBlocked(Ljava/util/UUID;III)Z', storageService, [appUuid, 10123, 5]), 1);
peerCall(SM, 'notifyAppIoResumed(Ljava/util/UUID;III)V', storageService, [appUuid, 10123, 5]);
assert.equal(peerCall(SM, 'isAppIoBlocked(Ljava/util/UUID;III)Z', storageService, [appUuid, 10123, 5]), 0);

// 路径转换与应用目录
const translated = peerCall(SM, 'translateAppToSystem(Ljava/io/File;II)Ljava/io/File;', storageService,
  [vm.makeFile('/storage/emulated/0/Android/data/com.example/files'), 1000, 10123]);
assert.equal(filePath(translated), '/mnt/user/0/com.example/files');
assert.equal(filePath(peerCall(SM, 'translateSystemToApp(Ljava/io/File;II)Ljava/io/File;', storageService,
  [translated, 1000, 10123])), '/storage/emulated/0/Android/data/com.example/files');
peerCall(SM, 'mkdirs(Ljava/io/File;)V', storageService, [vm.makeFile('/data/local/tests/storage')]);
assert.equal(vm.makeFile('/data/local/tests/storage').$peer.path, '/data/local/tests/storage');

// 静态卷列表/主卷/文件卷映射
const staticVolumes = stat(SM, 'getVolumeList(II)[Landroid/os/storage/StorageVolume;', [0, 0]);
assert.ok(staticVolumes.$data.length >= 2);
assert.equal(peerCall(SV, 'isPrimary()Z', staticVolumes.$data[0]), 1);
assert.equal(stat(SM, 'getPrimaryVolume([Landroid/os/storage/StorageVolume;)Landroid/os/storage/StorageVolume;', [staticVolumes]),
  staticVolumes.$data[0]);
const fileVolume = stat(SM, 'getStorageVolume(Ljava/io/File;I)Landroid/os/storage/StorageVolume;',
  [vm.makeFile('/storage/sdcard0/Music'), 0]);
assert.ok(fileVolume);
assert.equal(peerCall(SV, 'isRemovable()Z', fileVolume), 1);

assert.equal(peerCall(SM, 'getManageSpaceActivityIntent(Ljava/lang/String;I)Landroid/app/PendingIntent;', storageService,
  ['com.example', 1]), null);
assert.equal(peerCall(SM, 'getExternalStorageMountMode(ILjava/lang/String;)I', storageService, [10123, 'com.example']), 1);

/* 24. ActivityManager：进程状态/兼容模式/用户切换/广播记账 */
const ACT = 'Landroid/app/ActivityManager;';
const activityService = vm.getSystemService('activity');
const LOCALE_LIST = 'Landroid/os/LocaleList;';

assert.equal(stat(ACT, 'staticGetMemoryClass()I'), 256);
assert.equal(stat(ACT, 'staticGetLargeMemoryClass()I'), 512);
assert.equal(stat(ACT, 'isLowRamDeviceStatic()Z'), 0);
assert.equal(stat(ACT, 'getMaxRecentTasksStatic()I'), 50);
assert.ok([0, 1].includes(stat(ACT, 'isHighEndGfx()Z')));
assert.equal(stat(ACT, 'processStateAmToProto(I)I', [-1]), 0);
assert.equal(stat(ACT, 'processStateAmToProto(I)I', [2]), 3);
assert.equal(stat(ACT, 'isProcStateBackground(I)Z', [7]), 0);
assert.equal(stat(ACT, 'isProcStateBackground(I)Z', [8]), 1);
assert.equal(stat(ACT, 'isForegroundService(I)Z', [4]), 1);
assert.equal(stat(ACT, 'isStartResultSuccessful(I)Z', [3]), 1);
assert.equal(stat(ACT, 'isStartResultSuccessful(I)Z', [-96]), 0);
assert.equal(stat(ACT, 'isStartResultFatalError(I)Z', [-96]), 1);
assert.equal(stat(ACT, 'procStateToString(I)Ljava/lang/String;', [2]), 'TOP');
assert.equal(stat(ACT, 'procStateToString(I)Ljava/lang/String;', [20]), 'NONEXISTENT');
assert.equal(stat(ACT, 'getCapabilitiesSummary(I)Ljava/lang/String;', [3]), 'FOREGROUND_LOCATION FOREGROUND_CAMERA');
assert.equal(stat(ACT, 'checkComponentPermission(Ljava/lang/String;IIZ)I', [null, 1000, 1000, true]), 0);
assert.equal(stat(ACT, 'checkUidPermission(Ljava/lang/String;I)I', ['android.permission.CAMERA', 10123]), 0);
assert.equal(stat(ACT, 'isSystemReady()Z'), 1);
assert.equal(stat(ACT, 'getCurrentUser()I'), 0);

// 兼容模式
peerCall(ACT, 'setFrontActivityScreenCompatMode(I)V', activityService, [1]);
assert.equal(peerCall(ACT, 'getFrontActivityScreenCompatMode()I', activityService), 1);
peerCall(ACT, 'setPackageScreenCompatMode(Ljava/lang/String;I)V', activityService, ['com.example', 2]);
assert.equal(peerCall(ACT, 'getPackageScreenCompatMode(Ljava/lang/String;)I', activityService, ['com.example']), 1);
peerCall(ACT, 'setPackageScreenCompatMode(Ljava/lang/String;I)V', activityService, ['com.example', 2]);
assert.equal(peerCall(ACT, 'getPackageScreenCompatMode(Ljava/lang/String;)I', activityService, ['com.example']), 0);
peerCall(ACT, 'setPackageAskScreenCompat(Ljava/lang/String;Z)V', activityService, ['com.example', true]);
assert.equal(peerCall(ACT, 'getPackageAskScreenCompat(Ljava/lang/String;)Z', activityService, ['com.example']), 1);

// 进程状态/重要性
const appUid = vm.appUid ?? 10000;
assert.equal(peerCall(ACT, 'getUidProcessState(I)I', activityService, [appUid]), 2);
assert.equal(peerCall(ACT, 'getUidProcessCapabilities(I)I', activityService, [appUid]), 15);
assert.equal(peerCall(ACT, 'getUidImportance(I)I', activityService, [appUid]), 100);
assert.ok(peerCall(ACT, 'getTotalRam()J', activityService) > 0n);
peerCall(ACT, 'killUid(ILjava/lang/String;)V', activityService, [appUid, 'test']);
assert.equal(peerCall(ACT, 'getUidProcessState(I)I', activityService, [appUid]), 20);
assert.equal(peerCall(ACT, 'getUidImportance(I)I', activityService, [appUid]), 1000);

// 用户切换/运行状态
assert.equal(peerCall(ACT, 'switchUser(I)Z', activityService, [0]), 0);
assert.equal(peerCall(ACT, 'switchUser(I)Z', activityService, [profileId]), 1);
assert.equal(stat(ACT, 'getCurrentUser()I'), profileId);
assert.equal(peerCall(ACT, 'switchUser(Landroid/os/UserHandle;)Z', activityService, [userHandle(0)]), 1);
assert.equal(stat(ACT, 'getCurrentUser()I'), 0);
assert.equal(peerCall(ACT, 'isUserRunning(I)Z', activityService, [0]), 1);
assert.equal(peerCall(ACT, 'startProfile(Landroid/os/UserHandle;)Z', activityService, [userHandle(0)]), 1);
assert.equal(peerCall(ACT, 'stopProfile(Landroid/os/UserHandle;)Z', activityService, [userHandle(profileId)]), 1);
assert.equal(peerCall(ACT, 'isUserRunning(I)Z', activityService, [profileId]), 0);
assert.equal(peerCall(ACT, 'switchUser(I)Z', activityService, [profileId]), 0);
stat(ACT, 'logoutCurrentUser()V');
assert.equal(stat(ACT, 'getCurrentUser()I'), 0);

// 区域设置
const localeList = stat(LOCALE_LIST, 'forLanguageTags(Ljava/lang/String;)Landroid/os/LocaleList;', ['zh-CN,en-US']);
peerCall(ACT, 'setDeviceLocales(Landroid/os/LocaleList;)V', activityService, [localeList]);
const supported = peerCall(ACT, 'getSupportedLocales()Ljava/util/Collection;', activityService);
assert.equal(supported.$peer.items.length, 2);
assert.equal(peerCall('Ljava/util/Locale;', 'toString()Ljava/lang/String;', supported.$peer.items[0]), 'zh-CN');

// 清理数据/URI 权限/内存裁剪
let removed = null;
peerCall(ACT, 'clearApplicationUserData(Ljava/lang/String;Landroid/content/pm/IPackageDataObserver;)Z', activityService,
  ['com.example', { onRemoveCompleted: (pkg, success) => { removed = [pkg, success]; } }]);
assert.deepEqual(removed, ['com.example', true]);
assert.equal(peerCall(ACT, 'getGrantedUriPermissions(Ljava/lang/String;)Landroid/content/pm/ParceledListSlice;',
  activityService, ['com.example']).$peer.items.length, 0);
peerCall(ACT, 'clearGrantedUriPermissions(Ljava/lang/String;)V', activityService, ['com.example']);
assert.equal(peerCall(ACT, 'setProcessMemoryTrimLevel(Ljava/lang/String;II)Z', activityService,
  ['com.example', 10123, 5]), true);
peerCall(ACT, 'forceStopPackage(Ljava/lang/String;)V', activityService, ['com.example']);
assert.equal(peerCall(ACT, 'getPackageImportance(Ljava/lang/String;)I', activityService, ['com.example']), 1000);

// 广播/闹钟/家庭可见性/转储
const sticky = vm.allocateRawObject('Landroid/content/Intent;');
sticky.$peer = { action: 'com.example.STICKY' };
stat(ACT, 'broadcastStickyIntent(Landroid/content/Intent;I)V', [sticky, 0]);
assert.equal(vm.$stickyBroadcasts.get('com.example.STICKY'), sticky);
stat(ACT, 'noteWakeupAlarm(Landroid/app/PendingIntent;Landroid/os/WorkSource;ILjava/lang/String;Ljava/lang/String;)V',
  [null, null, 10123, 'com.example', 'tag']);
assert.equal(vm.$activityManagerState.wakeupAlarms.length, 1);
let homeVisible = null;
peerCall(ACT, 'addHomeVisibilityListener(Ljava/util/concurrent/Executor;Landroid/app/HomeVisibilityListener;)V',
  activityService, [null, { onHomeVisibilityChanged: (visible) => { homeVisible = visible; } }]);
assert.equal(homeVisible, true);
const service = stat(ACT, 'getService()Landroid/app/IActivityManager;');
assert.equal(service.$peer.service, true);
stat(ACT, 'dumpPackageStateStatic(Ljava/io/FileDescriptor;Ljava/lang/String;)V',
  [{ $peer: { path: '/data/local/tmp/am-dump.txt' } }, 'com.example']);
assert.match(vm.$activityManagerState.dumpText, /Package \[com\.example\]/);
assert.equal(peerCall(ACT, 'getBugreportWhitelistedPackages()Ljava/util/List;', activityService).$peer.items.length, 0);

/* 25. Context / ContextWrapper：偏好文件、广播、执行器、服务与上下文派生 */
const CTX = 'Landroid/content/Context;';
const CTXW = 'Landroid/content/ContextWrapper;';
const SP = 'Landroid/content/SharedPreferences;';
const SPE = 'Landroid/content/SharedPreferences$Editor;';

const ctx = {};
const ctxCall = (key, args = [], target = ctx) => peerCall(CTX, key, target, args);

assert.equal(stat(CTX, 'getToken(Landroid/content/Context;)Landroid/os/IBinder;', [ctx]), null);
ctxCall('setTheme(I)V', [16973839]);
assert.equal(ctxCall('getThemeResId()I'), 16973839);
assert.equal(ctxCall('getDisplayId()I'), 0);
ctxCall('updateDisplay(I)V', [3]);
assert.equal(ctxCall('getDisplayId()I'), 3);
assert.equal(ctxCall('getUserId()I'), 0);
assert.equal(ctxCall('getUser()Landroid/os/UserHandle;').$peer.id, 0);
assert.equal(ctxCall('isCredentialProtectedStorage()Z'), 1);
assert.equal(ctxCall('isConfigurationContext()Z'), 0);
assert.equal(ctxCall('getSharedPreferencesPath(Ljava/lang/String;)Ljava/io/File;', ['settings']).$peer.path,
  '/data/user/0/app/shared_prefs/settings.xml');
assert.equal(ctxCall('getPreloadsFileCache()Ljava/io/File;').$peer.path, '/data/preloads/file_cache/app');
assert.equal(ctxCall('getCrateDir(Ljava/lang/String;)Ljava/io/File;', ['cache']).$peer.path,
  '/data/user/0/app/crate/cache');

// 偏好文件：写入真实 XML，清空内存后可由 reload 恢复
const prefs = ctxCall('getSharedPreferences(Ljava/lang/String;I)Landroid/content/SharedPreferences;', ['settings', 0]);
const editor = peerCall(SP, 'edit()Landroid/content/SharedPreferences$Editor;', prefs);
peerCall(SPE, 'putString(Ljava/lang/String;Ljava/lang/String;)Landroid/content/SharedPreferences$Editor;', editor, ['theme', 'dark']);
peerCall(SPE, 'putInt(Ljava/lang/String;I)Landroid/content/SharedPreferences$Editor;', editor, ['count', 2]);
assert.equal(peerCall(SPE, 'commit()Z', editor), 1);
const prefsXml = new TextDecoder().decode(VIRTUAL_FS.read('/data/user/0/app/shared_prefs/settings.xml'));
assert.match(prefsXml, /<string name="theme">dark<\/string>/);
assert.match(prefsXml, /<int name="count" value="2" \/>/);

let changedKey = null;
const prefListener = { onSharedPreferenceChanged: (_prefs, key) => { changedKey = key; } };
peerCall(SP, 'registerOnSharedPreferenceChangeListener(Landroid/content/SharedPreferences$OnSharedPreferenceChangeListener;)V',
  prefs, [prefListener]);
const editor2 = peerCall(SP, 'edit()Landroid/content/SharedPreferences$Editor;', prefs);
peerCall(SPE, 'putBoolean(Ljava/lang/String;Z)Landroid/content/SharedPreferences$Editor;', editor2, ['enabled', true]);
peerCall(SPE, 'apply()V', editor2);
assert.equal(changedKey, 'enabled');
peerCall(SP, 'unregisterOnSharedPreferenceChangeListener(Landroid/content/SharedPreferences$OnSharedPreferenceChangeListener;)V',
  prefs, [prefListener]);

vm.$sharedPrefs.delete('settings');
ctxCall('reloadSharedPreferences()V');
assert.equal(peerCall(SP, 'getString(Ljava/lang/String;Ljava/lang/String;)Ljava/lang/String;', prefs, ['theme', null]), 'dark');
assert.equal(peerCall(SP, 'getInt(Ljava/lang/String;I)I', prefs, ['count', 0]), 2);
assert.equal(peerCall(SP, 'getBoolean(Ljava/lang/String;Z)Z', prefs, ['enabled', false]), 1);

// 广播：动态注册、优先级排序、结果接收器与注销
const ping = vm.allocateRawObject('Landroid/content/Intent;');
ping.$peer = { action: 'com.example.PING', categories: [] };
const receipts = [];
const receiverLow = { onReceive: (_context, intent) => receipts.push(['low', intent]) };
const receiverHigh = { onReceive: (_context, intent) => receipts.push(['high', intent]) };
ctxCall('registerReceiver(Landroid/content/BroadcastReceiver;Landroid/content/IntentFilter;)Landroid/content/Intent;',
  [receiverLow, { $peer: { actions: ['com.example.PING'], categories: [] } }]);
ctxCall('registerReceiver(Landroid/content/BroadcastReceiver;Landroid/content/IntentFilter;)Landroid/content/Intent;',
  [receiverHigh, { $peer: { actions: ['com.example.PING'], categories: [], priority: 10 } }]);
ctxCall('sendBroadcast(Landroid/content/Intent;)V', [ping]);
assert.equal(receipts.length, 2);
assert.equal(receipts[0][0], 'low');
assert.ok(receipts[0][1] === ping, '低优先级接收器收到同一 Intent 实例');
assert.equal(receipts[1][0], 'high');
assert.ok(receipts[1][1] === ping, '高优先级接收器收到同一 Intent 实例');

receipts.length = 0;
let resultReceiverCalled = false;
ctxCall('sendOrderedBroadcast(Landroid/content/Intent;Ljava/lang/String;Landroid/content/BroadcastReceiver;Landroid/os/Handler;ILjava/lang/String;Landroid/os/Bundle;)V',
  [ping, null, { onReceive: () => { resultReceiverCalled = true; } }, null, 0, null, null]);
assert.equal(resultReceiverCalled, true);
assert.deepEqual(receipts.map((entry) => entry[0]), ['high', 'low']);

ctxCall('unregisterReceiver(Landroid/content/BroadcastReceiver;)V', [receiverLow]);
ctxCall('unregisterReceiver(Landroid/content/BroadcastReceiver;)V', [receiverHigh]);
receipts.length = 0;
ctxCall('sendBroadcast(Landroid/content/Intent;)V', [ping]);
assert.equal(receipts.length, 0);

// 主线程执行器：无 Handler 时同步执行 Runnable
const executor = ctxCall('getMainExecutor()Ljava/util/concurrent/Executor;');
let ran = false;
call('Ljava/util/concurrent/Executor;', 'execute(Ljava/lang/Runnable;)V', executor, [{ run: () => { ran = true; } }]);
assert.equal(ran, true);

// ThreadPoolExecutor 的 5 参构造（Markor 直接 new ThreadPoolExecutor(...)）：
// 构造后 execute 必须真的执行任务，队列要能取到。
{
  const tpeClass = 'Ljava/util/concurrent/ThreadPoolExecutor;';
  const queueClass = 'Ljava/util/concurrent/LinkedBlockingQueue;';
  const tpe = vm.allocateRawObject(tpeClass);
  tpe.$peer = new (defOf(tpeClass).ctor)(vm, tpe);
  const queue = vm.allocateRawObject(queueClass);
  queue.$peer = new (defOf(queueClass).ctor)(vm, queue);
  peerCall(tpeClass, '<init>(IIJLjava/util/concurrent/TimeUnit;Ljava/util/concurrent/BlockingQueue;)V',
    tpe, [1, 1, 0n, null, queue]);
  assert.equal(tpe.$peer.queue, queue, '队列要保存下来，getQueue 才有值');
  let pooled = false;
  peerCall('Ljava/util/concurrent/ExecutorService;', 'execute(Ljava/lang/Runnable;)V', tpe, [{ run: () => { pooled = true; } }]);
  assert.equal(pooled, true, 'ThreadPoolExecutor.execute 必须执行任务');
  peerCall('Ljava/util/concurrent/ExecutorService;', 'shutdown()V', tpe, []);
  pooled = false;
  peerCall('Ljava/util/concurrent/ExecutorService;', 'execute(Ljava/lang/Runnable;)V', tpe, [{ run: () => { pooled = true; } }]);
  assert.equal(pooled, false, 'shutdown 之后不应再执行任务');
}

// 服务：启动/停止与绑定/解绑真实组件和回调
const serviceIntent = vm.allocateRawObject('Landroid/content/Intent;');
serviceIntent.$peer = { component: 'com.example.Svc', packageName: 'com.example' };
const component = ctxCall('startService(Landroid/content/Intent;)Landroid/content/ComponentName;', [serviceIntent]);
assert.equal(component.$peer.cls, 'com.example.Svc');
assert.equal(vm.$startedServices.size, 1);
assert.equal(ctxCall('stopService(Landroid/content/Intent;)Z', [serviceIntent]), true);
assert.equal(vm.$startedServices.size, 0);

let bound = null;
const connection = {
  onServiceConnected: (name, binder) => { bound = [name, binder]; },
  onServiceDisconnected: () => { bound = null; },
};
assert.equal(ctxCall('bindService(Landroid/content/Intent;Landroid/content/ServiceConnection;I)Z', [serviceIntent, connection, 1]), true);
assert.equal(bound[0].$peer.cls, 'com.example.Svc');
assert.equal(bound[1].$peer.descriptor, 'com.example/com.example.Svc');
const dispatcher = ctxCall('getServiceDispatcher(Landroid/content/ServiceConnection;Landroid/os/Handler;I)Landroid/app/IServiceConnection;',
  [connection, null, 0]);
assert.equal(dispatcher.$peer.connection, connection);
ctxCall('unbindService(Landroid/content/ServiceConnection;)V', [connection]);
assert.equal(bound, null);
assert.equal(vm.$boundServices.size, 0);

// ContextWrapper：构造/附加、委托与上下文派生
const base = {};
const wrapper = {};
call(CTXW, '<init>(Landroid/content/Context;)V', wrapper, [base]);
assert.equal(call(CTXW, 'getBaseContext()Landroid/content/Context;', wrapper), base);
assert.equal(call(CTXW, 'getSharedPreferencesPath(Ljava/lang/String;)Ljava/io/File;', wrapper, ['w']).$peer.path,
  '/data/user/0/app/shared_prefs/w.xml');
assert.equal(call(CTXW, 'getMainExecutor()Ljava/util/concurrent/Executor;', wrapper), executor);
assert.throws(() => call(CTXW, 'attachBaseContext(Landroid/content/Context;)V', wrapper, [{}]));

const wrapperToken = vm.allocateRawObject('Landroid/os/IBinder;');
const tokenContext = call(CTXW, 'createTokenContext(Landroid/os/IBinder;Landroid/view/Display;)Landroid/content/Context;',
  wrapper, [wrapperToken, null]);
assert.ok(stat(CTX, 'getToken(Landroid/content/Context;)Landroid/os/IBinder;', [tokenContext.$peer]) === wrapperToken);
const userContext = call(CTXW, 'createContextAsUser(Landroid/os/UserHandle;I)Landroid/content/Context;',
  wrapper, [userHandle(7), 0]);
assert.equal(call(CTX, 'getUserId()I', userContext.$peer), 7);
assert.equal(call(CTX, 'getUser()Landroid/os/UserHandle;', userContext.$peer).$peer.id, 7);

const featureContext = call(CTX, 'createFeatureContext(Ljava/lang/String;)Landroid/content/Context;', ctx, ['camera']);
assert.equal(call(CTX, 'getFeatureId()Ljava/lang/String;', featureContext.$peer), 'camera');
const deviceContext = call(CTX, 'createCredentialProtectedStorageContext()Landroid/content/Context;', ctx);
assert.equal(call(CTX, 'isCredentialProtectedStorage()Z', deviceContext.$peer), 1);
const displayAdjustments = call(CTX, 'getDisplayAdjustments(I)Landroid/view/DisplayAdjustments;', ctx, [2]);
assert.equal(displayAdjustments.$peer.displayId, 2);

const autofillOptions = vm.allocateRawObject('Landroid/content/AutofillOptions;');
call(CTXW, 'setAutofillOptions(Landroid/content/AutofillOptions;)V', wrapper, [autofillOptions]);
assert.ok(call(CTXW, 'getAutofillOptions()Landroid/content/AutofillOptions;', wrapper).$peer === autofillOptions);
call(CTX, 'setAutofillClient(Landroid/view/autofill/AutofillManager$AutofillClient;)V', ctx, [{ client: true }]);
assert.equal(call(CTX, 'getAutofillClient()Landroid/view/autofill/AutofillManager$AutofillClient;', ctx).client, true);
assert.equal(call(CTX, 'isAutofillCompatibilityEnabled()Z', ctx), 0);
call(CTX, 'destroy()V', ctx);

/* 26. PackageManager：包状态、运行时权限、安装/清理、首选 Activity 与存储迁移 */
const PM = 'Landroid/content/pm/PackageManager;';
const pm = { vm };
const pmCall = (key, args = []) => call(PM, key, pm, args);
const pmStat = (key, args = []) => stat(PM, key, args);

assert.equal(pmCall('getUserId()I'), 0);
assert.equal(pmCall('getPackageUidAsUser(Ljava/lang/String;II)I', ['app', 0, 0]), 10000);
assert.equal(pmCall('getPackageUidAsUser(Ljava/lang/String;II)I', ['other', 0, 0]), -1);
assert.equal(pmCall('getPermissionControllerPackageName()Ljava/lang/String;'), 'com.android.permissioncontroller');
assert.equal(pmCall('arePermissionsIndividuallyControlled()Z'), 0);

// 包安装/隐藏/暂停状态
assert.equal(pmCall('installExistingPackageAsUser(Ljava/lang/String;I)I', ['com.example.extra', 0]), 0);
assert.equal(pmCall('getInstalledPackagesAsUser(II)Ljava/util/List;', [0, 0]).$peer.items.length, 2, '当前包 + 安装包');
assert.equal(pmCall('isPackageAvailable(Ljava/lang/String;)Z', ['com.example.extra']), 1);
assert.equal(pmCall('setApplicationHiddenSettingAsUser(Ljava/lang/String;ZLandroid/os/UserHandle;)Z',
  ['com.example.extra', true, userHandle(0)]), true);
assert.equal(pmCall('getApplicationHiddenSettingAsUser(Ljava/lang/String;Landroid/os/UserHandle;)Z',
  ['com.example.extra', userHandle(0)]), true);
assert.equal(pmCall('setPackagesSuspended([Ljava/lang/String;ZLandroid/os/PersistableBundle;Landroid/os/PersistableBundle;Ljava/lang/String;)[Ljava/lang/String;',
  [vm.newArray('[Ljava/lang/String;', 1, ['com.example.extra']), true, null, null, 'reason']).$data.length, 0);
assert.equal(pmCall('isPackageSuspendedForUser(Ljava/lang/String;I)Z', ['com.example.extra', 0]), 1);

// 运行时权限 + 监听回调
let pmPermChanged = 0;
const permListener = { onPermissionsChanged: () => { pmPermChanged++; } };
pmCall('addOnPermissionsChangeListener(Landroid/content/pm/PackageManager$OnPermissionsChangedListener;)V', [permListener]);
pmCall('grantRuntimePermission(Ljava/lang/String;Ljava/lang/String;Landroid/os/UserHandle;)V',
  ['app', 'android.permission.CAMERA', userHandle(0)]);
assert.equal(pmPermChanged, 1);
assert.equal(pmCall('getPermissionFlags(Ljava/lang/String;Ljava/lang/String;Landroid/os/UserHandle;)I',
  ['app', 'android.permission.CAMERA', userHandle(0)]), 0);
pmCall('updatePermissionFlags(Ljava/lang/String;Ljava/lang/String;IILandroid/os/UserHandle;)V',
  ['app', 'android.permission.CAMERA', 2, 2, userHandle(0)]);
assert.equal(pmCall('shouldShowRequestPermissionRationale(Ljava/lang/String;)Z', ['android.permission.CAMERA']), 1);
pmCall('revokeRuntimePermission(Ljava/lang/String;Ljava/lang/String;Landroid/os/UserHandle;)V',
  ['app', 'android.permission.CAMERA', userHandle(0)]);
assert.equal(pmPermChanged, 3, '授权/改标记/撤销都通知监听器');
pmCall('removeOnPermissionsChangeListener(Landroid/content/pm/PackageManager$OnPermissionsChangedListener;)V', [permListener]);

const requestIntent = pmCall('buildRequestPermissionsIntent([Ljava/lang/String;)Landroid/content/Intent;',
  [vm.newArray('[Ljava/lang/String;', 1, ['android.permission.CAMERA'])]);
assert.equal(requestIntent.$peer.action, 'android.content.pm.action.REQUEST_PERMISSIONS');
const uids = pmCall('getNamesForUids([I)[Ljava/lang/String;', [intArray([10000, 10123])]);
assert.equal(uids.$data[0], 'app');
assert.equal(uids.$data[1], null);
assert.equal(pmCall('getUidForSharedUser(Ljava/lang/String;)I', ['app']), 10000);
assert.equal(pmCall('getUidForSharedUser(Ljava/lang/String;)I', ['unknown.user']), -1);

// 首选 Activity / Intent 验证 / 默认浏览器
const filter = vm.allocateRawObject('Landroid/content/IntentFilter;');
filter.$peer = { actions: ['android.intent.action.VIEW'], categories: [] };
pmCall('addPreferredActivityAsUser(Landroid/content/IntentFilter;I[Landroid/content/ComponentName;Landroid/content/ComponentName;I)V',
  [filter, 0, vm.newArray('[Landroid/content/ComponentName;', 0, null), ({ $peer: { pkg: 'pkg', cls: 'Act' } }), 0]);
assert.equal(pmCall('getAllIntentFilters(Ljava/lang/String;)Ljava/util/List;', [vm.packageName]).$peer.items.length, 1);
pmCall('verifyIntentFilter(IILjava/util/List;)V', [7, 2, ({ $peer: { items: [] } })]);
assert.equal(vm.$packageManagerState.verifications.get(7), 2);
assert.equal(pmCall('getIntentVerificationStatusAsUser(Ljava/lang/String;I)I', ['pkg', 0]), 0);
assert.equal(pmCall('updateIntentVerificationStatusAsUser(Ljava/lang/String;II)Z', ['pkg', 3]), true);
assert.equal(pmCall('getIntentVerificationStatusAsUser(Ljava/lang/String;I)I', ['pkg', 0]), 3);
assert.equal(pmCall('getDefaultBrowserPackageNameAsUser(I)Ljava/lang/String;'), null);
assert.equal(pmCall('setDefaultBrowserPackageNameAsUser(Ljava/lang/String;I)Z', ['com.example.browser', 0]), true);
assert.equal(pmCall('getDefaultBrowserPackageNameAsUser(I)Ljava/lang/String;'), 'com.example.browser');

// 安装/卸载与数据清理回调
let pmDeleted = null;
pmCall('deletePackageAsUser(Ljava/lang/String;Landroid/content/pm/IPackageDeleteObserver;II)V',
  ['com.example.extra', { packageDeleted: (pkg, code) => { pmDeleted = [pkg, code]; } }, 0, 0]);
assert.equal(pmDeleted[0], 'com.example.extra');
assert.equal(pmDeleted[1], 1);
assert.equal(pmCall('isPackageAvailable(Ljava/lang/String;)Z', ['com.example.extra']), 0);

VIRTUAL_FS.write('/data/user/0/app/databases/data.db', new TextEncoder().encode('db'));
let pmDataRemoved = null;
pmCall('clearApplicationUserData(Ljava/lang/String;Landroid/content/pm/IPackageDataObserver;)V',
  ['app', { onRemoveCompleted: (pkg, ok) => { pmDataRemoved = [pkg, ok]; } }]);
assert.equal(pmDataRemoved[1], true);
assert.equal(VIRTUAL_FS.read('/data/user/0/app/databases/data.db'), null);

VIRTUAL_FS.write('/data/user/0/app/cache/c.bin', new TextEncoder().encode('1234'));
let cacheRemoved = false;
pmCall('deleteApplicationCacheFiles(Ljava/lang/String;Landroid/content/pm/IPackageDataObserver;)V',
  ['app', { onRemoveCompleted: () => { cacheRemoved = true; } }]);
assert.equal(cacheRemoved, true);
assert.equal(VIRTUAL_FS.read('/data/user/0/app/cache/c.bin'), null);

VIRTUAL_FS.write('/data/user/0/app/files/f.bin', new TextEncoder().encode('12345678'));
let pmStatsResult = null;
pmCall('getPackageSizeInfo(Ljava/lang/String;Landroid/content/pm/IPackageStatsObserver;)V',
  ['app', { onGetStatsCompleted: (value, ok) => { pmStatsResult = [value, ok]; } }]);
assert.equal(pmStatsResult[1], true);
assert.ok(pmStatsResult[0].$peer.dataSize >= 8);
assert.equal(pmStatsResult[0].$peer.packageName, 'app');

// KeySet 签名与存储迁移
const pmSigning = pmCall('getSigningKeySet(Ljava/lang/String;)Landroid/content/pm/KeySet;', ['app']);
assert.equal(pmCall('isSignedBy(Ljava/lang/String;Landroid/content/pm/KeySet;)Z', ['app', pmSigning]), 1);
assert.equal(pmCall('isSignedByExactly(Ljava/lang/String;Landroid/content/pm/KeySet;)Z', ['app', pmSigning]), 1);
assert.equal(pmCall('getMoveStatus(I)I', [0]), 1);
let pmMoveStatus = null;
pmCall('registerMoveCallback(Landroid/content/pm/PackageManager$MoveCallback;Landroid/os/Handler;)V',
  [{ onStatusChanged: (status) => { pmMoveStatus = status; } }, null]);
assert.equal(pmCall('movePackage(Ljava/lang/String;Landroid/os/storage/VolumeInfo;)I',
  ['app', pmCall('getPrimaryStorageCurrentVolume()Landroid/os/storage/VolumeInfo;')]), 0);
assert.equal(pmMoveStatus, 1);
assert.equal(pmCall('getPrimaryStorageCandidateVolumes()Ljava/util/List;').$peer.items.length, 2);
assert.equal(pmStat('isMoveStatusFinished(I)Z', [1]), 1);
assert.equal(pmStat('isMoveStatusFinished(I)Z', [0]), 0);

// 静态状态转换与缓存
assert.equal(pmStat('installStatusToString(I)Ljava/lang/String;', [0]), 'INSTALL_SUCCEEDED');
assert.equal(pmStat('installStatusToString(I)Ljava/lang/String;', [-4]), 'INSTALL_FAILED_INSUFFICIENT_STORAGE');
assert.equal(pmStat('installStatusToPublicStatus(I)I', [-4]), 5);
assert.equal(pmStat('deleteStatusToString(I)Ljava/lang/String;', [1]), 'DELETE_SUCCEEDED');
assert.equal(pmStat('deleteStatusToPublicStatus(I)I', [1]), 0);
assert.equal(pmStat('permissionFlagToString(I)Ljava/lang/String;', [3]), 'USER_SET|USER_FIXED');
pmStat('corkPackageInfoCache()V');
assert.equal(vm.$packageManagerState.cacheCorked, true);
pmStat('uncorkPackageInfoCache()V');
assert.equal(vm.$packageManagerState.cacheCorked, false);
assert.equal(pmStat('getPackageInfoAsUserCached(Ljava/lang/String;II)Landroid/content/pm/PackageInfo;',
  ['app', 0, 0]).$peer.packageName, 'app');

// 其它隐藏状态：有害警告、验证器、Instant App cookie、ArtManager
pmCall('setHarmfulAppWarning(Ljava/lang/String;Ljava/lang/CharSequence;)V', ['bad', 'warning']);
assert.equal(pmCall('getHarmfulAppWarning(Ljava/lang/String;)Ljava/lang/CharSequence;', ['bad']), 'warning');
assert.equal(pmCall('getVerifierDeviceIdentity()Landroid/content/pm/VerifierDeviceIdentity;').$peer.identity, 'apkjs-verifier');
assert.equal(pmCall('setInstantAppCookie([B)Z', [vm.newArray('[B', 2, [1, 2])]), true);
assert.equal(pmCall('getArtManager()Landroid/content/pm/dex/ArtManager;').$peer.vm, vm);
assert.equal(pmCall('getDefaultTextClassifierPackageName()Ljava/lang/String;'), 'com.android.textclassifier');
assert.equal(pmCall('isPackageStateProtected(Ljava/lang/String;I)Z', ['com.android.systemui', 0]), 1);
assert.equal(pmCall('isPackageStateProtected(Ljava/lang/String;I)Z', ['com.example', 0]), 0);

/* 27. View：隐藏的无障碍/RTL/矩阵/滚动条/查找/调试 API */
const VW = 'Landroid/view/View;';
const rootView = new View(vm.contextObject);
rootView.$vm = vm;
rootView.left = 30;
rootView.top = 40;
rootView.right = 230;
rootView.bottom = 140;
const vw = { vm, object: null, view: rootView };
const vwCall = (key, args = []) => call(VW, key, vw, args);
const vwStat = (key, args = []) => stat(VW, key, args);

assert.equal(vwCall('fitsSystemWindows()Z'), 0);
rootView.fitsSystemWindows = true;
assert.equal(vwCall('fitsSystemWindows()Z'), 1);
const inRect = { left: 10, top: 20, right: 30, bottom: 40 };
const outRect = {};
assert.equal(vwCall('computeFitSystemWindows(Landroid/graphics/Rect;Landroid/graphics/Rect;)Z', [inRect, outRect]), 1);
assert.equal(outRect.left, 10);
assert.equal(outRect.bottom, 40);
vwCall('makeFrameworkOptionalFitsSystemWindows()V');
assert.equal(vwCall('isFrameworkOptionalFitsSystemWindows()Z'), 1);
vwCall('setAutofilled(ZZ)V', [true, true]);
assert.equal(rootView.$autofilled, true);
assert.equal(rootView.$autofillHideHighlight, true);

assert.equal(vwCall('getRawLayoutDirection()I'), -1);
assert.equal(vwCall('isLayoutRtl()Z'), 0);
rootView.layoutDirection = 1;
assert.equal(vwCall('isLayoutRtl()Z'), 1);
assert.equal(vwCall('isLayoutDirectionInherited()Z'), 0);
assert.equal(vwCall('resolveLayoutDirection()Z'), 1);
assert.equal(vwCall('resolveRtlPropertiesIfNeeded()Z'), 1);
assert.equal(vwCall('resolveRtlPropertiesIfNeeded()Z'), 0, '已解析后不再变化');
vwCall('resetRtlProperties()V');
vwCall('resetResolvedLayoutDirection()V');
rootView.layoutDirection = -1;
assert.equal(vwCall('isLayoutDirectionInherited()Z'), 1);

vwCall('setHasTranslationTransientState(Z)V', [true]);
assert.equal(vwCall('hasTranslationTransientState()Z'), 1);
vwCall('setAssistBlocked(Z)V', [true]);
assert.equal(vwCall('isAssistBlocked()Z'), 1);
vwCall('setFocusedInCluster()V');
assert.equal(rootView.$focusedInCluster, true);

// 无障碍：焦点、动作、文本、选择
assert.equal(vwCall('requestAccessibilityFocus()Z'), 1);
assert.equal(rootView.$accessibilityFocused, true);
vwCall('clearAccessibilityFocus()V');
assert.equal(rootView.$accessibilityFocused, false);
assert.equal(vwCall('includeForAccessibility()Z'), 1);
assert.equal(vwCall('isActionableForAccessibility()Z'), 0);
rootView.clickable = true;
assert.equal(vwCall('isActionableForAccessibility()Z'), 1);
rootView.listeners.click = () => {};
assert.equal(vwCall('performAccessibilityActionInternal(ILandroid/os/Bundle;)Z', [0x10, null]), 1);
assert.equal(vwCall('performAccessibilityActionInternal(ILandroid/os/Bundle;)Z', [0x1, null]), 0);
rootView.focusable = true;
assert.equal(vwCall('performAccessibilityActionInternal(ILandroid/os/Bundle;)Z', [0x1, null]), 1);
rootView.contentDescription = 'hello';
assert.equal(vwCall('getIterableTextForAccessibility()Ljava/lang/CharSequence;'), 'hello');
assert.equal(vwCall('isAccessibilitySelectionExtendable()Z'), 0);
vwCall('setAccessibilitySelection(II)V', [1, 4]);
assert.equal(vwCall('getAccessibilitySelectionStart()I'), 1);
assert.equal(vwCall('getAccessibilitySelectionEnd()I'), 4);
assert.equal(vwCall('isAccessibilitySelectionExtendable()Z'), 1);
assert.equal(vwCall('getIteratorForGranularity(I)Landroid/view/AccessibilityIterators$TextSegmentIterator;', [4]).$peer.granularity, 4);
vwCall('notifyViewAccessibilityStateChangedIfNeeded(I)V', [8]);
vwCall('notifySubtreeAccessibilityStateChangedIfNeeded()V');
assert.ok(rootView.$subtreeAccessibilityState > 0);

// 悬停/指针/IME/窗口/输入连接
const hovered = new View(vm.contextObject);
hovered.right = 100;
hovered.bottom = 100;
rootView.$hoveredChild = hovered;
assert.equal(vwCall('hasHoveredChild()Z'), 1);
assert.equal(vwCall('pointInHoveredChild(Landroid/view/MotionEvent;)Z', [{ $peer: { x: 50, y: 50 } }]), 1);
assert.equal(vwCall('pointInHoveredChild(Landroid/view/MotionEvent;)Z', [{ $peer: { x: 150, y: 50 } }]), 0);
assert.equal(vwCall('canReceivePointerEvents()Z'), 1);
rootView.alpha = 0;
assert.equal(vwCall('canReceivePointerEvents()Z'), 0);
rootView.alpha = 1;
rootView.focusable = true;
rootView.focusableInTouchMode = true;
assert.equal(vwCall('hasImeFocus()Z'), 1);
const frame = {};
vm.screen = { width: 1080, height: 1920, invalidate() {} };
vwCall('getWindowDisplayFrame(Landroid/graphics/Rect;)V', [frame]);
assert.equal(frame.right, 1080);
assert.equal(frame.bottom, 1920);
vwCall('onInputConnectionOpenedInternal(Landroid/view/inputmethod/InputConnection;Landroid/view/inputmethod/EditorInfo;Landroid/os/Handler;)V',
  [{ connection: true }, { editor: true }, null]);
assert.equal(rootView.$editorInfo.editor, true);
vwCall('onInputConnectionClosedInternal()V');
assert.equal(rootView.$editorInfo, null);

assert.equal(vwCall('handleScrollBarDragging(Landroid/view/MotionEvent;)Z', [{ $peer: { x: 220, y: 50 } }]), 1);
assert.equal(rootView.$draggingScrollBar, 'vertical');
const scrollParent = new View(vm.contextObject);
scrollParent.$scrollContainer = true;
rootView.parent = scrollParent;
assert.equal(vwCall('isInScrollingContainer()Z'), 1);
rootView.parent = null;

// 矩阵/阴影/裁剪/命中/布局参数
assert.equal(vwCall('hasIdentityMatrix()Z'), 1);
rootView.scaleX = 2;
rootView.translationX = 10;
assert.equal(vwCall('hasIdentityMatrix()Z'), 0);
assert.equal(vwCall('getInverseMatrix()Landroid/graphics/Matrix;').$peer.values[0], 0.5);
assert.equal(vwCall('getInverseMatrix()Landroid/graphics/Matrix;').$peer.values[2], -5);
assert.equal(vwCall('hasShadow()Z'), 0);
rootView.elevation = 4;
assert.equal(vwCall('hasShadow()Z'), 1);
vwCall('setRevealClip(ZFFF)V', [true, 10, 20, 5]);
assert.equal(rootView.$revealClip.radius, 5);
assert.equal(vwCall('pointInView(FFF)Z', [50, 50, 0]), 1);
assert.equal(vwCall('pointInView(FFF)Z', [500, 50, 0]), 0);
rootView.layoutParams = null;
vwCall('resolveLayoutParams()V');
assert.equal(rootView.layoutParams.width, -2);

// 绘制缓存/父级失效/透明标志/滚动条
vwCall('invalidate(Z)V');
vwCall('invalidateParentCaches()V');
vwCall('computeOpaqueFlags()V');
rootView.background = { alpha: 255 };
vwCall('computeOpaqueFlags()V');
assert.equal(rootView.$opaqueBackground, true);
rootView.scrollBarStyle = 0x01000000;
assert.equal(vwCall('hasOpaqueScrollbars()Z'), 1);
assert.equal(vwCall('getViewRootImpl()Landroid/view/ViewRootImpl;').$peer.view, rootView);
assert.equal(vwCall('getThreadedRenderer()Landroid/view/ThreadedRenderer;'), null);
rootView.fadingEdge = 1;
rootView.fadingEdgeLength = 24;
assert.equal(vwCall('getFadingEdge()I'), 1);
assert.equal(vwCall('getFadingEdgeLength()I'), 24);
rootView.background = { getPadding: () => ({ left: 2, top: 3, right: 4, bottom: 5 }) };
rootView.paddingLeft = 0;
vwCall('recomputePadding()V');
assert.equal(rootView.paddingLeft, 2);
assert.equal(rootView.paddingBottom, 5);
rootView.scrollBarStyle = 0x01000000;
rootView.verticalScrollBarEnabled = true;
assert.equal(vwCall('isVerticalScrollBarHidden()Z'), 0);
vwCall('onDrawHorizontalScrollBar(Landroid/graphics/Canvas;Landroid/graphics/drawable/Drawable;IIII)V', [null, null, 0, 0, 10, 10]);
vwCall('onDrawVerticalScrollBar(Landroid/graphics/Canvas;Landroid/graphics/drawable/Drawable;IIII)V', [null, null, 0, 0, 10, 10]);

// RTL/内边距/分离/窗口/显示
vwCall('onMovedToDisplay(ILandroid/content/res/Configuration;)V', [3, { displayId: 3 }]);
assert.equal(rootView.displayId, 3);
vwCall('resolvePadding()V');
assert.equal(rootView.$resolvedPaddingLeft, rootView.paddingLeft);
vwCall('resetResolvedPadding()V');
vwCall('onDetachedFromWindowInternal()V');
assert.equal(rootView.$detached, true);
assert.equal(vwCall('getWindow()Landroid/view/IWindow;').$peer.view, rootView);
vwCall('outputDirtyFlags(Ljava/lang/String;ZI)V', ['flags ', true, 7]);
assert.equal(rootView.$dirtyFlagsLogged, 'flags 0');
vwCall('destroyHardwareResources()V');
vwCall('dispatchGetDisplayList()V');
assert.equal(vwCall('canHaveDisplayList()Z'), 1);
assert.equal(vwCall('updateDisplayListIfDirty()Landroid/graphics/RenderNode;').$peer.width, 200);
assert.equal(vwCall('createSnapshot(Landroid/view/ViewDebug$CanvasProvider;Z)Landroid/graphics/Bitmap;').$peer.height, 100);
rootView.$fadeOffset = true;
assert.equal(vwCall('getFadeTop(Z)I', [true]), 40);
assert.equal(vwCall('getFadeHeight(Z)I', [true]), 100);
assert.equal(vwStat('isLayoutModeOptical(Ljava/lang/Object;)Z', [{ $peer: { layoutMode: 1 } }]), 1);
rootView.left = 0;
rootView.top = 0;
rootView.right = 300;
rootView.bottom = 200;
assert.equal(vwCall('setFrame(IIII)Z', [10, 20, 310, 220]), 1);
assert.equal(rootView.right, 310);
assert.equal(vwCall('setFrame(IIII)Z', [10, 20, 310, 220]), 0);

// Drawable/焦点高亮/内边距/光学 Insets
vwCall('resolveDrawables()V');
assert.equal(rootView.$resolvedDrawables, true);
vwCall('onResolveDrawables(I)V', [1]);
assert.equal(rootView.$resolvedDrawablesDirection, 1);
vwCall('resetResolvedDrawables()V');
assert.equal(rootView.$resolvedDrawables, false);
rootView.background = null;
rootView.foreground = null;
rootView.focusable = true;
assert.equal(vwCall('isDefaultFocusHighlightNeeded(Landroid/graphics/drawable/Drawable;Landroid/graphics/drawable/Drawable;)Z', [null, null]), 1);
assert.equal(vwCall('isForegroundInsidePadding()Z'), 1);
vwCall('internalSetPadding(IIII)V', [1, 2, 3, 4]);
assert.equal(rootView.paddingRight, 3);
vwCall('resetPaddingToInitialValues()V');
assert.equal(rootView.paddingLeft, 0);
const optical = vm.allocateRawObject('Landroid/graphics/Insets;');
optical.$peer = { left: 1, top: 2, right: 3, bottom: 4 };
vwCall('setOpticalInsets(Landroid/graphics/Insets;)V', [optical]);
assert.equal(vwCall('getOpticalInsets()Landroid/graphics/Insets;').$peer.bottom, 4);

// 坐标转换/查找
const location = vwCall('getLocationOnScreen()[I');
assert.equal(location.$data[0], 20);
assert.equal(location.$data[1], 20);
const motion = { $peer: { x: 5, y: 6 } };
assert.equal(vwCall('toGlobalMotionEvent(Landroid/view/MotionEvent;)Z', [motion]), 1);
assert.equal(motion.$peer.x, 25);
assert.equal(motion.$peer.y, 26);
assert.equal(vwCall('toLocalMotionEvent(Landroid/view/MotionEvent;)Z', [motion]), 1);
assert.equal(motion.$peer.x, 5);
const child = new View(vm.contextObject);
child.id = 42;
child.tag = 'needle';
child.$accessibilityId = 9;
child.$autofillId = 7;
child.$transitioning = true;
child.$transitionName = 'hero';
rootView.children.push(child);
assert.ok(vwCall('findViewTraversal(I)Landroid/view/View;', [42]) === child);
assert.ok(vwCall('findViewWithTagTraversal(Ljava/lang/Object;)Landroid/view/View;', ['needle']) === child);
assert.ok(vwCall('findViewByAccessibilityIdTraversal(I)Landroid/view/View;', [9]) === child);
assert.ok(vwCall('findViewByAutofillIdTraversal(I)Landroid/view/View;', [7]) === child);
assert.ok(vwCall('findViewByPredicate(Ljava/util/function/Predicate;)Landroid/view/View;', [{ test: (node) => node === child }]) === child);
assert.ok(vwCall('findViewByPredicateInsideOut(Landroid/view/View;Ljava/util/function/Predicate;)Landroid/view/View;',
  [child, { test: (node) => node === child }]) === child);
assert.ok(vwCall('findViewByPredicateTraversal(Ljava/util/function/Predicate;Landroid/view/View;)Landroid/view/View;',
  [{ test: () => true }, child]) === rootView);

// 根命名空间/标签/调试/系统 UI
vwCall('setIsRootNamespace(Z)V', [true]);
assert.equal(vwCall('isRootNamespace()Z'), 1);
vwCall('setTagInternal(ILjava/lang/Object;)V', [7, 'internal']);
assert.equal(rootView.$internalTags.get(7), 'internal');
vwCall('debug()V');
vwCall('debug(I)V', [2]);
assert.equal(vwStat('debugIndent(I)Ljava/lang/String;', [2]), '    ');
vwCall('setDisabledSystemUiVisibility(I)V', [8]);
assert.equal(rootView.$disabledSystemUiVisibility, 8);
vwCall('onSystemBarAppearanceChanged(I)V', [2]);
assert.equal(rootView.$systemBarAppearance, 2);

// 移动任务/系统对话框/透明区域/滚动系数
assert.equal(vwCall('startMovingTask(FF)Z', [10, 20]), 1);
assert.equal(rootView.$movingTask.startX, 10);
vwCall('finishMovingTask()V');
assert.equal(rootView.$movingTask, null);
rootView.$closeSystemDialogListeners = [(reason) => { rootView.$closeReason = reason; }];
vwCall('onCloseSystemDialogs(Ljava/lang/String;)V', ['home']);
assert.equal(rootView.$closeReason, 'home');
const region = { $peer: {} };
vwCall('applyDrawableToTransparentRegion(Landroid/graphics/drawable/Drawable;Landroid/graphics/Region;)V',
  [{ alpha: 255 }, region]);
assert.equal(region.$peer.opaque, true);
assert.equal(vwCall('getVerticalScrollFactor()F'), 1);
assert.equal(vwCall('getHorizontalScrollFactor()F'), 1);

// 文本方向/对齐/转场/快捷键/编码/tooltip
assert.equal(vwCall('getRawTextDirection()I'), -1);
assert.equal(vwCall('isTextDirectionInherited()Z'), 1);
rootView.textDirection = 1;
assert.equal(vwCall('resolveTextDirection()Z'), 1);
vwCall('resetResolvedTextDirection()V');
assert.equal(vwCall('getRawTextAlignment()I'), -1);
assert.equal(vwCall('isTextAlignmentInherited()Z'), 1);
rootView.textAlignment = 2;
assert.equal(vwCall('resolveTextAlignment()Z'), 1);
vwCall('resetResolvedTextAlignment()V');
const transitioning = [];
vwCall('captureTransitioningViews(Ljava/util/List;)V', [{ $peer: { items: transitioning } }]);
assert.equal(transitioning.length, 1);
const named = new Map();
vwCall('findNamedViews(Ljava/util/Map;)V', [{ $peer: { map: named } }]);
assert.ok(named.get('hero') === child);
rootView.$keyboardShortcuts = ['ctrl+k'];
const shortcuts = [];
vwCall('requestKeyboardShortcuts(Ljava/util/List;I)V', [{ $peer: { items: shortcuts } }, 0]);
assert.equal(shortcuts.length, 1);
assert.equal(vwCall('createScrollCaptureCallbackInternal(Landroid/graphics/Rect;Landroid/graphics/Point;)Landroid/view/ScrollCaptureCallback;').$peer.view, rootView);
const encoder = { $peer: { properties: new Map() } };
vwCall('encode(Landroid/view/ViewHierarchyEncoder;)V', [encoder]);
assert.equal(encoder.$peer.properties.get('right'), 310);
vwCall('encodeProperties(Landroid/view/ViewHierarchyEncoder;)V', [encoder]);
assert.equal(encoder.$peer.properties.get('visibility'), 0);
vwCall('setTooltip(Ljava/lang/CharSequence;)V', ['tip']);
assert.equal(vwCall('getTooltip()Ljava/lang/CharSequence;'), 'tip');
rootView.$tooltipView = child;
assert.ok(vwCall('getTooltipView()Landroid/view/View;') === child);
vwCall('setDetached(Z)V', [true]);
assert.equal(rootView.$detached, true);
rootView.translationCallback = { callback: true };
assert.equal(vwCall('getViewTranslationCallback()Landroid/view/translation/ViewTranslationCallback;').callback, true);
vwCall('clearViewTranslationResponse()V');
assert.equal(rootView.$translationResponse, null);
assert.equal(vwStat('isDefaultFocusHighlightEnabled()Z'), 1);

/* 28. StrictMode：策略掩码、违规分发与活动计数 */
const SMD = 'Landroid/os/StrictMode;';
const TP = 'Landroid/os/StrictMode$ThreadPolicy;';
const TPB = 'Landroid/os/StrictMode$ThreadPolicy$Builder;';
const VPB = 'Landroid/os/StrictMode$VmPolicy$Builder;';
const SMB = 'Landroid/os/StrictMode$Span;';

const tb = {};
call(TPB, '<init>()V', tb);
assert.ok(call(TPB, 'detectDiskReads()Landroid/os/StrictMode$ThreadPolicy$Builder;', tb) === tb);
call(TPB, 'detectDiskWrites()Landroid/os/StrictMode$ThreadPolicy$Builder;', tb);
call(TPB, 'detectNetwork()Landroid/os/StrictMode$ThreadPolicy$Builder;', tb);
call(TPB, 'detectCustomSlowCalls()Landroid/os/StrictMode$ThreadPolicy$Builder;', tb);
call(TPB, 'detectResourceMismatches()Landroid/os/StrictMode$ThreadPolicy$Builder;', tb);
call(TPB, 'detectUnbufferedIo()Landroid/os/StrictMode$ThreadPolicy$Builder;', tb);
call(TPB, 'detectExplicitGc()Landroid/os/StrictMode$ThreadPolicy$Builder;', tb);
const threadPolicy = call(TPB, 'build()Landroid/os/StrictMode$ThreadPolicy;', tb);
assert.equal(threadPolicy.$peer.mask, 0x7f);
stat(SMD, 'setThreadPolicy(Landroid/os/StrictMode$ThreadPolicy;)V', [threadPolicy]);
assert.equal(stat(SMD, 'getThreadPolicyMask()I'), 0x7f);
assert.ok(stat(SMD, 'getThreadPolicy()Landroid/os/StrictMode$ThreadPolicy;') === threadPolicy);

assert.equal(stat(SMD, 'allowThreadDiskWritesMask()I'), 0x7f);
assert.equal(stat(SMD, 'getThreadPolicyMask()I'), 0x7c);
assert.equal(stat(SMD, 'allowThreadDiskReadsMask()I'), 0x7c);
assert.equal(stat(SMD, 'getThreadPolicyMask()I'), 0x7c);

call(TPB, 'permitDiskReads()Landroid/os/StrictMode$ThreadPolicy$Builder;', tb);
call(TPB, 'permitDiskWrites()Landroid/os/StrictMode$ThreadPolicy$Builder;', tb);
const laxThread = call(TPB, 'build()Landroid/os/StrictMode$ThreadPolicy;', tb);
assert.equal(laxThread.$peer.mask, 0x7c);
call(TPB, 'permitAll()Landroid/os/StrictMode$ThreadPolicy$Builder;', tb);
assert.equal(call(TPB, 'build()Landroid/os/StrictMode$ThreadPolicy;', tb).$peer.mask, 0);
assert.equal(stat(SMD, 'allowThreadViolations()Landroid/os/StrictMode$ThreadPolicy;').$peer.mask, 0);

const logged = [];
stat(SMD, 'setViolationLogger(Landroid/os/StrictMode$ViolationLogger;)V', [{
  onViolation(violation) { logged.push(violation.$peer.message); },
}]);
stat(SMD, 'setThreadPolicyMask(I)V', [0x3]);
stat(SMD, 'noteDiskWrite()V');
stat(SMD, 'noteDiskRead()V');
stat(SMD, 'noteSlowCall(Ljava/lang/String;)V', ['slow']);
assert.deepEqual(logged, ['Disk write', 'Disk read']);

const threadSeen = [];
call(TPB, '<init>()V', tb);
call(TPB, 'detectDiskWrites()Landroid/os/StrictMode$ThreadPolicy$Builder;', tb);
call(TPB, 'penaltyListener(Ljava/util/concurrent/Executor;Landroid/os/StrictMode$OnThreadViolationListener;)Landroid/os/StrictMode$ThreadPolicy$Builder;',
  tb, [{ execute() {} }, { onThreadViolation(violation) { threadSeen.push(violation.$peer.kind); } }]);
const listenedThread = call(TPB, 'build()Landroid/os/StrictMode$ThreadPolicy;', tb);
assert.equal(listenedThread.$peer.listeners.length, 1);
stat(SMD, 'setThreadPolicy(Landroid/os/StrictMode$ThreadPolicy;)V', [listenedThread]);
stat(SMD, 'noteDiskWrite()V');
assert.deepEqual(threadSeen, ['thread']);

const vmBuilder = {};
call(VPB, '<init>()V', vmBuilder);
assert.ok(call(VPB, 'detectAll()Landroid/os/StrictMode$VmPolicy$Builder;', vmBuilder) === vmBuilder);
const fullVm = call(VPB, 'build()Landroid/os/StrictMode$VmPolicy;', vmBuilder);
assert.equal(fullVm.$peer.mask, 0x7ffe);
stat(SMD, 'setVmPolicy(Landroid/os/StrictMode$VmPolicy;)V', [fullVm]);
assert.equal(stat(SMD, 'vmFileUriExposureEnabled()Z'), 1);
assert.equal(stat(SMD, 'vmCleartextNetworkEnabled()Z'), 1);
assert.equal(stat(SMD, 'vmUnsafeIntentLaunchEnabled()Z'), 1);
call(VPB, 'permitActivityLeaks()Landroid/os/StrictMode$VmPolicy$Builder;', vmBuilder);
call(VPB, 'permitUntaggedSockets()Landroid/os/StrictMode$VmPolicy$Builder;', vmBuilder);
call(VPB, 'permitUnsafeIntentLaunch()Landroid/os/StrictMode$VmPolicy$Builder;', vmBuilder);
const trimmedVm = call(VPB, 'build()Landroid/os/StrictMode$VmPolicy;', vmBuilder);
assert.equal(trimmedVm.$peer.mask & 0x2, 0);
stat(SMD, 'setVmPolicy(Landroid/os/StrictMode$VmPolicy;)V', [trimmedVm]);
assert.equal(stat(SMD, 'vmFileUriExposureEnabled()Z'), 1);

const activityClass = vm.getClassObject('Lcom/example/MainActivity;');
call(VPB, '<init>()V', vmBuilder);
call(VPB, 'detectAll()Landroid/os/StrictMode$VmPolicy$Builder;', vmBuilder);
call(VPB, 'setClassInstanceLimit(Ljava/lang/Class;I)Landroid/os/StrictMode$VmPolicy$Builder;', vmBuilder, [activityClass, 1]);
const limitVm = call(VPB, 'build()Landroid/os/StrictMode$VmPolicy;', vmBuilder);
assert.equal(limitVm.$peer.classInstanceLimit.get('Lcom/example/MainActivity;'), 1);
stat(SMD, 'setVmPolicy(Landroid/os/StrictMode$VmPolicy;)V', [limitVm]);
const activity = { $nativeClass: 'Lcom/example/MainActivity;' };
assert.ok(stat(SMD, 'trackActivity(Ljava/lang/Object;)Ljava/lang/Object;', [activity]) === activity);
stat(SMD, 'incrementExpectedActivityCount(Ljava/lang/Class;)V', [activityClass]);
logged.length = 0;
stat(SMD, 'conditionallyCheckInstanceCounts()V');
assert.ok(logged.some((message) => message.includes('Lcom/example/MainActivity;')));
stat(SMD, 'decrementExpectedActivityCount(Ljava/lang/Class;)V', [activityClass]);
stat(SMD, 'decrementExpectedActivityCount(Ljava/lang/Class;)V', [activityClass]);

const systemApp = { $peer: { flags: 0x1 } };
const thirdPartyApp = { $peer: { flags: 0x0 } };
assert.equal(stat(SMD, 'isBundledSystemApp(Landroid/content/pm/ApplicationInfo;)Z', [systemApp]), 1);
assert.equal(stat(SMD, 'isBundledSystemApp(Landroid/content/pm/ApplicationInfo;)Z', [thirdPartyApp]), 0);
stat(SMD, 'initThreadDefaults(Landroid/content/pm/ApplicationInfo;)V', [thirdPartyApp]);
assert.equal(stat(SMD, 'getThreadPolicyMask()I'), 0xf);
stat(SMD, 'initThreadDefaults(Landroid/content/pm/ApplicationInfo;)V', [systemApp]);
assert.equal(stat(SMD, 'getThreadPolicyMask()I'), 0xc);
stat(SMD, 'initVmDefaults(Landroid/content/pm/ApplicationInfo;)V', [thirdPartyApp]);
assert.equal(stat(SMD, 'vmCleartextNetworkEnabled()Z'), 1);
stat(SMD, 'initVmDefaults(Landroid/content/pm/ApplicationInfo;)V', [systemApp]);
assert.equal(stat(SMD, 'vmCleartextNetworkEnabled()Z'), 0);

stat(SMD, 'enableDeathOnFileUriExposure()V');
assert.equal(vm.$strictModeState.deathOnFileUriExposure, true);
stat(SMD, 'disableDeathOnFileUriExposure()V');
assert.equal(vm.$strictModeState.deathOnFileUriExposure, false);

const fileUri = vm.allocateRawObject('Landroid/net/Uri;');
fileUri.$peer = { $value: 'file:///data/app/base.apk' };
logged.length = 0;
stat(SMD, 'onFileUriExposed(Landroid/net/Uri;Ljava/lang/String;)V', [fileUri, 'open']);
assert.ok(logged.some((message) => message.includes('file:///data/app/base.apk')));
stat(SMD, 'assertUiContext(Landroid/content/Context;Ljava/lang/String;)V', [vm.contextObject, 'getWindowManager']);
stat(SMD, 'assertConfigurationContext(Landroid/content/Context;Ljava/lang/String;)V', [vm.contextObject, 'getResources']);

const span = stat(SMD, 'enterCriticalSpan(Ljava/lang/String;)Landroid/os/StrictMode$Span;', ['work']);
assert.equal(span.$peer.name, 'work');
call(SMB, 'finish()V', span);
assert.equal(span.$peer.finished, true);

/* 29. Process：进程表、线程组/调度器、/proc 解析与冻结状态 */
const PR = 'Landroid/os/Process;';
assert.equal(stat(PR, 'myPid()I'), 4242);
assert.equal(stat(PR, 'myPpid()I'), 4241);
assert.equal(stat(PR, 'isCoreUid(I)Z', [1000]), 1);
assert.equal(stat(PR, 'isCoreUid(I)Z', [10123]), 0);
assert.equal(stat(PR, 'isIsolated(I)Z', [95000]), 1);
assert.equal(stat(PR, 'isIsolated(I)Z', [10123]), 0);

const started = stat(PR,
  'start(Ljava/lang/String;Ljava/lang/String;II[IIIILjava/lang/String;Ljava/lang/String;Ljava/lang/String;Ljava/lang/String;Ljava/lang/String;Ljava/lang/String;IZ[JLjava/util/Map;Ljava/util/Map;ZZ[Ljava/lang/String;)Landroid/os/Process$ProcessStartResult;',
  ['com.example.Svc', 'com.example:svc', 10123, 10123, null, 0, 0, 31, 'se', 'arm64', 'arm64', '/data',
    null, 'com.example', 0, true, null, null, null, false, false, null]);
assert.ok(started.$peer.pid >= 4300);
assert.equal(started.$peer.usingWrapper, false);
assert.equal(stat(PR, 'getUidForPid(I)I', [started.$peer.pid]), 10123);
assert.equal(stat(PR, 'getParentPid(I)I', [started.$peer.pid]), 4242);
assert.equal(stat(PR, 'getThreadGroupLeader(I)I', [started.$peer.pid]), started.$peer.pid);
assert.ok(Array.from(stat(PR, 'getPids(Ljava/lang/String;[I)[I', ['com.example', vm.newArray('[I', 0, null)]).$data)
  .includes(started.$peer.pid));
const commandPids = Array.from(stat(PR, 'getPidsForCommands([Ljava/lang/String;)[I',
  [vm.newArray('[Ljava/lang/String;', 1, ['com.example:svc'])]).$data);
assert.ok(commandPids.includes(started.$peer.pid));

const webView = stat(PR,
  'startWebView(Ljava/lang/String;Ljava/lang/String;II[IIIILjava/lang/String;Ljava/lang/String;Ljava/lang/String;Ljava/lang/String;Ljava/lang/String;Ljava/lang/String;[J[Ljava/lang/String;)Landroid/os/Process$ProcessStartResult;',
  ['com.example.Web', 'com.example:web', 10124, 10124, null, 0, 0, 31, 'se', 'arm64', 'arm64', '/data',
    null, 'com.example', null, null]);
assert.ok(webView.$peer.pid > started.$peer.pid);

assert.equal(stat(PR, 'createProcessGroup(II)I', [10123, started.$peer.pid]), 0);
assert.ok(stat(PR, 'getProcessGroup(I)I', [started.$peer.pid]) >= 1000);
stat(PR, 'setProcessGroup(II)V', [started.$peer.pid, 77]);
assert.equal(stat(PR, 'getProcessGroup(I)I', [started.$peer.pid]), 77);
stat(PR, 'setThreadGroup(II)V', [500, 88]);
assert.equal(stat(PR, 'getProcessGroup(I)I', [500]), 88);
stat(PR, 'setThreadGroupAndCpuset(II)V', [501, 89]);
assert.equal(stat(PR, 'getProcessGroup(I)I', [501]), 89);

assert.equal(stat(PR, 'getThreadScheduler(I)I', [started.$peer.pid]), -1);
stat(PR, 'setThreadScheduler(III)V', [started.$peer.pid, 1, 5]);
assert.equal(stat(PR, 'getThreadScheduler(I)I', [started.$peer.pid]), 1);
assert.equal(stat(PR, 'getThreadPriority(I)I', [started.$peer.pid]), 5);
stat(PR, 'setThreadPriority(II)V', [started.$peer.pid, -5]);
assert.equal(stat(PR, 'getThreadPriority(I)I', [started.$peer.pid]), -5);
assert.throws(() => stat(PR, 'setThreadPriority(II)V', [started.$peer.pid, 99]), /Priority out of range/);

stat(PR, 'setCanSelfBackground(Z)V', [false]);
assert.equal(vm.$processState.canSelfBackground, false);
assert.equal(stat(PR, 'setSwappiness(IZ)Z', [100, false]), 1);
assert.equal(vm.$processState.swappiness, 100);
stat(PR, 'setArgV0(Ljava/lang/String;)V', ['renamed']);
assert.equal(vm.$processState.argv0, 'renamed');
assert.equal(stat(PR, 'setUid(I)I', [10050]), 0);
assert.equal(vm.$processState.uid, 10050);
assert.equal(stat(PR, 'setGid(I)I', [10051]), 0);
assert.equal(vm.$processState.gid, 10051);

VIRTUAL_FS.write('/proc/self/status', new TextEncoder().encode(
  'Name:\tapp\nVmSize:\t 2048 kB\nVmRSS:\t 1024 kB\n'));
const procLongs = vm.newArray('[J', 2, null);
stat(PR, 'readProcLines(Ljava/lang/String;[Ljava/lang/String;[J)V',
  ['/proc/self/status', vm.newArray('[Ljava/lang/String;', 2, ['VmSize', 'VmRSS']), procLongs]);
assert.deepEqual(Array.from(procLongs.$data), [2048n, 1024n]);

VIRTUAL_FS.write('/proc/self/stat', new TextEncoder().encode('123 456 789'));
const statLongs = vm.newArray('[J', 2, null);
assert.equal(stat(PR, 'readProcFile(Ljava/lang/String;[I[Ljava/lang/String;[J[F)Z',
  ['/proc/self/stat', intArray([0x2000, 0x2000]), null, statLongs, null]), 1);
assert.deepEqual(Array.from(statLongs.$data), [123n, 456n]);

const lineBytes = new TextEncoder().encode('789 012');
const parsedLongs = vm.newArray('[J', 2, null);
assert.equal(stat(PR, 'parseProcLine([BII[I[Ljava/lang/String;[J[F)Z',
  [lineBytes, 0, lineBytes.length, intArray([0x2000, 0x2000]), null, parsedLongs, null]), 1);
assert.deepEqual(Array.from(parsedLongs.$data), [789n, 12n]);

assert.ok(stat(PR, 'getPss(I)J', [started.$peer.pid]) > 0n);
assert.equal(stat(PR, 'getRss(I)[J', [started.$peer.pid]).$data[0], 16n * 1024n);
assert.equal(stat(PR, 'isThreadInProcess(II)Z', [started.$peer.pid, started.$peer.pid]), 1);
assert.equal(stat(PR, 'isThreadInProcess(II)Z', [9999, started.$peer.pid]), 0);
stat(PR, 'setProcessFrozen(IIZ)V', [10123, started.$peer.pid, true]);
assert.equal(vm.$processState.processes.get(started.$peer.pid).frozen, true);
stat(PR, 'enableFreezer(Z)V', [true]);
assert.equal(vm.$processState.freezerEnabled, true);

assert.equal(stat(PR, 'killProcessGroup(II)I', [10123, started.$peer.pid]), 0);
assert.equal(stat(PR, 'getProcessGroup(I)I', [started.$peer.pid]), -1);
stat(PR, 'removeAllProcessGroups()V');
assert.equal(vm.$processState.killedGroups.length, 0);

stat(PR, 'setStartTimes(JJ)V', [111n, 222n]);
assert.equal(stat(PR, 'getStartElapsedRealtime()J'), 111n);
assert.equal(stat(PR, 'getStartUptimeMillis()J'), 222n);

assert.equal(stat(PR, 'supportsPidFd()Z'), 0);
const pidFd = stat(PR, 'openPidFd(II)Ljava/io/FileDescriptor;', [4242, 0]);
assert.equal(pidFd.$peer.path, '/proc/4242');

stat(PR, 'waitForProcessDeath(II)V', [started.$peer.pid, 100]);
assert.equal(stat(PR, 'getUidForPid(I)I', [started.$peer.pid]), -1);
stat(PR, 'killProcessQuiet(I)V', [webView.$peer.pid]);
assert.equal(stat(PR, 'getUidForPid(I)I', [webView.$peer.pid]), -1);

/* 30. IntentFilter / Intent：验证状态、动态类型、MIME 组、Parcel/XML 与迁移逻辑 */
const IF = 'Landroid/content/IntentFilter;';
const iFilter = {};
defOf(IF).methods.get('<init>()V')(iFilter, [], vm);
call(IF, 'addAction(Ljava/lang/String;)V', iFilter, ['android.intent.action.VIEW']);
call(IF, 'addCategory(Ljava/lang/String;)V', iFilter, ['android.intent.category.BROWSABLE']);
call(IF, 'addDataScheme(Ljava/lang/String;)V', iFilter, ['https']);
assert.equal(call(IF, 'handlesWebUris(Z)Z', iFilter, [true]), 1);
assert.equal(call(IF, 'handleAllWebDataURI()Z', iFilter), 1);
assert.equal(call(IF, 'needsVerification()Z', iFilter), 0);
call(IF, 'setAutoVerify(Z)V', iFilter, [true]);
assert.equal(call(IF, 'needsVerification()Z', iFilter), 1);
call(IF, 'setVerified(Z)V', iFilter, [true]);
assert.equal(call(IF, 'isVerified()Z', iFilter), 1);
call(IF, 'setOrder(I)V', iFilter, [7]);
assert.equal(call(IF, 'getOrder()I', iFilter), 7);

assert.equal(call(IF, 'getVisibilityToInstantApp()I', iFilter), -1);
call(IF, 'setVisibilityToInstantApp(I)V', iFilter, [1]);
assert.equal(call(IF, 'isVisibleToInstantApp()Z', iFilter), 1);
assert.equal(call(IF, 'isExplicitlyVisibleToInstantApp()Z', iFilter), 1);
assert.equal(call(IF, 'isImplicitlyVisibleToInstantApp()Z', iFilter), 0);
call(IF, 'setVisibilityToInstantApp(I)V', iFilter, [0]);
assert.equal(call(IF, 'isImplicitlyVisibleToInstantApp()Z', iFilter), 1);

call(IF, 'addDataType(Ljava/lang/String;)V', iFilter, ['text/plain']);
call(IF, 'addDynamicDataType(Ljava/lang/String;)V', iFilter, ['image/png']);
assert.equal(call(IF, 'countStaticDataTypes()I', iFilter), 1);
assert.equal(call(IF, 'hasExactDataType(Ljava/lang/String;)Z', iFilter, ['image/png']), 1);
assert.equal(call(IF, 'hasExactDynamicDataType(Ljava/lang/String;)Z', iFilter, ['text/plain']), 0);
assert.equal(call(IF, 'hasExactStaticDataType(Ljava/lang/String;)Z', iFilter, ['text/plain']), 1);
const typeList = call(IF, 'dataTypes()Ljava/util/List;', iFilter);
assert.deepEqual(Array.from(typeList.$peer.items), ['text/plain']);
call(IF, 'clearDynamicDataTypes()V', iFilter);
assert.equal(call(IF, 'hasExactDynamicDataType(Ljava/lang/String;)Z', iFilter, ['image/png']), 0);

call(IF, 'addMimeGroup(Ljava/lang/String;)V', iFilter, ['images']);
assert.equal(call(IF, 'hasMimeGroup(Ljava/lang/String;)Z', iFilter, ['images']), 1);
assert.equal(call(IF, 'getMimeGroup(I)Ljava/lang/String;', iFilter, [0]), 'images');
assert.equal(call(IF, 'countMimeGroups()I', iFilter), 1);
const groupIterator = call(IF, 'mimeGroupsIterator()Ljava/util/Iterator;', iFilter);
assert.deepEqual(groupIterator.$peer.snapshot, ['images']);

const filterPattern = { $peer: { pattern: '/foo', type: 0 } };
const filterAuthority = { $peer: { host: 'example.com', port: 443 } };
call(IF, 'addDataSchemeSpecificPart(Landroid/os/PatternMatcher;)V', iFilter, [filterPattern]);
assert.equal(call(IF, 'hasDataSchemeSpecificPart(Landroid/os/PatternMatcher;)Z', iFilter, [filterPattern]), 1);
call(IF, 'addDataAuthority(Landroid/content/IntentFilter$AuthorityEntry;)V', iFilter, [filterAuthority]);
assert.equal(call(IF, 'hasDataAuthority(Landroid/content/IntentFilter$AuthorityEntry;)Z', iFilter, [filterAuthority]), 1);
call(IF, 'addDataPath(Landroid/os/PatternMatcher;)V', iFilter, [filterPattern]);
assert.equal(call(IF, 'hasDataPath(Landroid/os/PatternMatcher;)Z', iFilter, [filterPattern]), 1);

const filterUri = { $peer: { $scheme: 'https', $host: 'example.com', $port: 443, $path: '/foo', $value: 'https://example.com/foo' } };
assert.equal(call(IF, 'matchDataAuthority(Landroid/net/Uri;Z)I', iFilter, [filterUri, false]), 2);
assert.equal(call(IF, 'matchDataAuthority(Landroid/net/Uri;Z)I', iFilter,
  [{ $peer: { $host: 'other.com', $port: 443 } }, false]), -1);

const hostList = call(IF, 'getHostsList()Ljava/util/ArrayList;', iFilter);
assert.deepEqual(Array.from(hostList.$peer.items), ['example.com']);
const hostArray = call(IF, 'getHosts()[Ljava/lang/String;', iFilter);
assert.deepEqual(Array.from(hostArray.$data), ['example.com']);

const filterCategories = { $peer: { items: ['android.intent.category.BROWSABLE'] } };
assert.equal(call(IF,
  'match(Ljava/lang/String;Ljava/lang/String;Ljava/lang/String;Landroid/net/Uri;Ljava/util/Set;Ljava/lang/String;ZLjava/util/Collection;)I',
  iFilter, ['android.intent.action.VIEW', 'text/plain', 'https', filterUri, filterCategories, null, true,
    { $peer: { items: [] } }]), 3);
const filterMismatches = { $peer: { items: [] } };
assert.equal(call(IF,
  'match(Ljava/lang/String;Ljava/lang/String;Ljava/lang/String;Landroid/net/Uri;Ljava/util/Set;Ljava/lang/String;ZLjava/util/Collection;)I',
  iFilter, ['android.intent.action.SEND', 'text/plain', 'https', filterUri, filterCategories, null, true,
    filterMismatches]), -4);
assert.equal(filterMismatches.$peer.items[0].reason, 'action');

const filterProto = { $peer: {} };
call(IF, 'dumpDebug(Landroid/util/proto/ProtoOutputStream;J)V', iFilter, [filterProto, 99]);
assert.equal(filterProto.$peer.written[0].order, 7);
assert.equal(call(IF, 'debugCheck()Z', iFilter), 1);

const filterParcel = { $peer: { written: [] } };
call(IF, 'writeToParcel(Landroid/os/Parcel;I)V', iFilter, [filterParcel, 0]);
const clonedFilter = {};
defOf(IF).methods.get('<init>(Landroid/os/Parcel;)V')(clonedFilter, [filterParcel], vm);
assert.equal(clonedFilter.order, 7);
assert.equal(clonedFilter.verified, true);
assert.deepEqual(clonedFilter.actions, ['android.intent.action.VIEW']);

const IN = 'Landroid/content/Intent;';
const iIntent = {};
defOf(IN).methods.get('<init>()V')(iIntent, [], vm);
call(IN, 'putExtra(Ljava/lang/String;Ljava/lang/String;)Landroid/content/Intent;', iIntent, ['name', 'value']);
assert.equal(call(IN, 'getExtra(Ljava/lang/String;)Ljava/lang/Object;', iIntent, ['name']), 'value');
assert.equal(call(IN, 'getExtra(Ljava/lang/String;Ljava/lang/Object;)Ljava/lang/Object;', iIntent, ['missing', 'fallback']), 'fallback');
const iBinder = { $descriptor: 'Landroid/os/IBinder;', $peer: { $binder: true } };
call(IN, 'putExtra(Ljava/lang/String;Landroid/os/IBinder;)Landroid/content/Intent;', iIntent, ['binder', iBinder]);
assert.ok(call(IN, 'getIBinderExtra(Ljava/lang/String;)Landroid/os/IBinder;', iIntent, ['binder']) === iBinder);
call(IN, 'removeUnsafeExtras()V', iIntent);
assert.equal(iIntent.extras.has('binder'), false);
assert.equal(iIntent.extras.get('name'), 'value');

call(IN, 'setLaunchToken(Ljava/lang/String;)V', iIntent, ['token-1']);
assert.equal(call(IN, 'getLaunchToken()Ljava/lang/String;', iIntent), 'token-1');
call(IN, 'prepareToLeaveUser(I)V', iIntent, [10]);
assert.equal(call(IN, 'getContentUserHint()I', iIntent), 10);
call(IN, 'setAllowFds(Z)V', iIntent, [false]);
call(IN, 'setDefusable(Z)V', iIntent, [false]);
assert.equal(iIntent.allowFds, false);
assert.equal(iIntent.defusable, false);

call(IN, 'addFlags(I)Landroid/content/Intent;', iIntent, [0x10]);
assert.equal(call(IN, 'isExcludingStopped()Z', iIntent), 1);
assert.equal(stat(IN, 'isAccessUriMode(I)Z', [0x00000040]), 1);
assert.equal(stat(IN, 'isAccessUriMode(I)Z', [0]), 0);
assert.equal(stat(IN, 'dockStateToString(I)Ljava/lang/String;', [2]), 'car');

call(IN, 'setAction(Ljava/lang/String;)Landroid/content/Intent;', iIntent, ['android.intent.action.VIEW']);
const webUri = { $peer: { $scheme: 'https', $host: 'example.com', $path: '/a', $value: 'https://example.com/a?q=1' } };
call(IN, 'setData(Landroid/net/Uri;)Landroid/content/Intent;', iIntent, [webUri]);
assert.equal(call(IN, 'hasWebURI()Z', iIntent), 1);
assert.equal(call(IN, 'isWebIntent()Z', iIntent), 1);
const secureShort = call(IN, 'toShortString(ZZZZ)Ljava/lang/String;', iIntent, [true, true, false, false]);
assert.ok(secureShort.includes('dat=https://example.com/a'));
assert.ok(!secureShort.includes('q=1'));
const fullShort = call(IN, 'toShortString(ZZZZ)Ljava/lang/String;', iIntent, [false, true, true, false]);
assert.ok(fullShort.includes('extras=1'));
const insecureString = call(IN, 'toInsecureString()Ljava/lang/String;', iIntent);
assert.ok(!insecureString.includes('extras='));
const shortBuilder = { $peer: { parts: [] } };
call(IN, 'toShortString(Ljava/lang/StringBuilder;ZZZZ)V', iIntent, [shortBuilder, false, true, false, false]);
assert.ok(shortBuilder.$peer.parts.join('').includes('act=android.intent.action.VIEW'));

const intentProto = { $peer: {} };
call(IN, 'dumpDebug(Landroid/util/proto/ProtoOutputStream;J)V', iIntent, [intentProto, 5]);
call(IN, 'dumpDebug(Landroid/util/proto/ProtoOutputStream;)V', iIntent, [intentProto]);
call(IN, 'dumpDebug(Landroid/util/proto/ProtoOutputStream;JZZZZ)V', iIntent, [intentProto, 6, false, true, false, false]);
assert.equal(intentProto.$peer.written.length, 3);
assert.equal(intentProto.$peer.written[0].fieldId, 5);

const intentParcel = { $peer: { written: [] } };
call(IN, 'writeToParcel(Landroid/os/Parcel;I)V', iIntent, [intentParcel, 0]);
const restoredIntent = {};
defOf(IN).methods.get('<init>(Landroid/os/Parcel;)V')(restoredIntent, [intentParcel], vm);
assert.equal(restoredIntent.action, 'android.intent.action.VIEW');
assert.equal(restoredIntent.extras.get('name'), 'value');
assert.equal(restoredIntent.contentUserHint, 10);

const intentSerializer = { $peer: { written: [] } };
call(IN, 'saveToXml(Lorg/xmlpull/v1/XmlSerializer;)V', iIntent, [intentSerializer]);
const fromXml = stat(IN, 'restoreFromXml(Lorg/xmlpull/v1/XmlPullParser;)Landroid/content/Intent;', [intentSerializer]);
assert.equal(fromXml.$peer.action, 'android.intent.action.VIEW');
assert.equal(fromXml.$peer.data.$peer.$value, 'https://example.com/a?q=1');

const command = { $peer: { args: [
  '-a', 'android.intent.action.VIEW',
  '-d', 'https://example.com/x',
  '-c', 'android.intent.category.BROWSABLE',
  '--es', 'k', 'v',
  '-n', 'com.demo/.Main',
], cursor: 0 } };
const parsedIntent = stat(IN,
  'parseCommandArgs(Landroid/os/ShellCommand;Landroid/content/Intent$CommandOptionHandler;)Landroid/content/Intent;',
  [command, null]);
assert.equal(parsedIntent.$peer.action, 'android.intent.action.VIEW');
assert.deepEqual(parsedIntent.$peer.categories, ['android.intent.category.BROWSABLE']);
assert.equal(parsedIntent.$peer.extras.get('k'), 'v');
assert.equal(parsedIntent.$peer.packageName, 'com.demo');
assert.equal(parsedIntent.$peer.className, 'com.demo.Main');
const helpWriter = { $peer: { lines: [] } };
stat(IN, 'printIntentArgsHelp(Ljava/io/PrintWriter;Ljava/lang/String;)V', [helpWriter, '  ']);
assert.ok(helpWriter.$peer.lines.length > 0);
assert.ok(helpWriter.$peer.lines[0].startsWith('  -a'));

const leaveIntent = {};
defOf(IN).methods.get('<init>()V')(leaveIntent, [], vm);
leaveIntent.extras.set('android.intent.extra.STREAM', { $peer: { $value: 'content://media/1' } });
assert.equal(call(IN, 'migrateExtraStreamToClipData()Z', leaveIntent), 1);
assert.ok(leaveIntent.clipData);
assert.equal(call(IN, 'migrateExtraStreamToClipData()Z', leaveIntent), 0);
call(IN, 'fixUris(I)V', leaveIntent, [3]);
assert.equal(leaveIntent.$fixMode, 3);
call(IN, 'prepareToLeaveProcess(Z)V', leaveIntent, [true]);
assert.equal(leaveIntent.$leavingProcess, true);
call(IN, 'prepareToEnterProcess(ZLandroid/content/AttributionSource;)V', leaveIntent, [false, null]);
assert.equal(leaveIntent.$leavingProcess, false);

const historyIntent = {};
defOf(IN).methods.get('<init>()V')(historyIntent, [], vm);
historyIntent.extras.set('unsafe', { $descriptor: 'Landroid/os/IBinder;' });
assert.equal(call(IN, 'canStripForHistory()Z', historyIntent), 1);
const strippedIntent = call(IN, 'maybeStripForHistory()Landroid/content/Intent;', historyIntent);
assert.equal(strippedIntent.$peer.extras.has('unsafe'), false);
historyIntent.extras.set('android.intent.extra.ORIGINATING_URI', 'x');
assert.equal(call(IN, 'canStripForHistory()Z', historyIntent), 0);
assert.ok(call(IN, 'maybeStripForHistory()Landroid/content/Intent;', historyIntent) === historyIntent);

const captureIntent = {};
defOf(IN).methods.get('<init>()V')(captureIntent, [], vm);
call(IN, 'setAction(Ljava/lang/String;)Landroid/content/Intent;', captureIntent, ['android.media.action.IMAGE_CAPTURE']);
assert.equal(call(IN, 'isImplicitImageCaptureIntent()Z', captureIntent), 1);
captureIntent.packageName = 'com.camera';
assert.equal(call(IN, 'isImplicitImageCaptureIntent()Z', captureIntent), 0);
call(IN, 'setAction(Ljava/lang/String;)Landroid/content/Intent;', captureIntent, ['android.intent.action.OPEN_DOCUMENT']);
assert.equal(call(IN, 'isDocument()Z', captureIntent), 1);

const intentServiceTarget = {};
defOf(IN).methods.get('<init>()V')(intentServiceTarget, [], vm);
intentServiceTarget.className = 'com.demo.Service';
intentServiceTarget.packageName = 'com.demo';
const serviceComponent = call(IN,
  'resolveSystemService(Landroid/content/pm/PackageManager;I)Landroid/content/ComponentName;',
  intentServiceTarget, [null, 0]);
assert.equal(serviceComponent.className, 'com.demo.Service');
assert.equal(serviceComponent.packageName, 'com.demo');

/* 31. Activity：隐藏 API 的真实状态、Autofill 视图遍历与跨用户启动 */
const ACTV = 'Landroid/app/Activity;';
vm.screen = null;
vm.registry.registerNative(new NativeClassDef('Lcom/example/MainActivity;', { super: 'Landroid/app/Activity;' }));
const actObject = vm.instantiate('Lcom/example/MainActivity;', []);
const act = vm.registry.getPeer(actObject);
vm.packageName = 'com.example';

// 组件名 / IBinder 令牌 / ActivityThread 单例
const actComponent = call(ACTV, 'getComponentName()Landroid/content/ComponentName;', act);
assert.equal(actComponent.$peer.pkg, 'com.example');
assert.equal(actComponent.$peer.cls, 'com.example.MainActivity');
const assistToken = call(ACTV, 'getAssistToken()Landroid/os/IBinder;', act);
assert.ok(assistToken === call(ACTV, 'getAssistToken()Landroid/os/IBinder;', act));
assert.equal(assistToken.$peer.label, 'assist');
assert.equal(call(ACTV, 'getShareableActivityToken()Landroid/os/IBinder;', act).$peer.label, 'shareable');
assert.ok(call(ACTV, 'getActivityThread()Landroid/app/ActivityThread;', act)
  === call(ACTV, 'getActivityThread()Landroid/app/ActivityThread;', act));

// Autofill / ContentCapture 客户端组件名与小工具方法
assert.equal(call(ACTV, 'autofillClientGetComponentName()Landroid/content/ComponentName;', act).$peer.cls,
  'com.example.MainActivity');
assert.equal(call(ACTV, 'contentCaptureClientGetComponentName()Landroid/content/ComponentName;', act).$peer.cls,
  'com.example.MainActivity');
let runnableRuns = 0;
call(ACTV, 'autofillClientRunOnUiThread(Ljava/lang/Runnable;)V', act, [{ run: () => { runnableRuns += 1; } }]);
assert.equal(runnableRuns, 1);
call(ACTV, 'autofillClientResetableStateAvailable()V', act);
assert.equal(act.$autofillResetableStateAvailable, true);

// AutofillId 自增与 Activity token 复用
const autoId1 = call(ACTV, 'autofillClientGetNextAutofillId()Landroid/view/autofill/AutofillId;', act);
assert.equal(autoId1.$peer.viewId, 1);
assert.equal(call(ACTV, 'getNextAutofillId()I', act), 2);
const actToken = call(ACTV, 'autofillClientGetActivityToken()Landroid/os/IBinder;', act);
assert.equal(actToken.$peer.label, 'activity');
assert.ok(call(ACTV, 'autofillClientGetActivityToken()Landroid/os/IBinder;', act) === actToken);
assert.ok(call('Landroid/content/Context;', 'getActivityToken()Landroid/os/IBinder;', actObject) === actToken);

// 基于真实视图树的 AutofillId / AccessibilityId 遍历
const actRoot = new View(vm.contextObject);
actRoot.attachedToWindow = true;
const autofillChild = new View(vm.contextObject);
autofillChild.$autofillId = 11;
autofillChild.$accessibilityId = 55;
const hiddenChild = new View(vm.contextObject);
hiddenChild.$autofillId = 12;
hiddenChild.visibility = 8;
autofillChild.children.push(hiddenChild);
hiddenChild.parent = autofillChild;
actRoot.children.push(autofillChild);
autofillChild.parent = actRoot;
act.decorView = actRoot;
act.contentView = autofillChild;
const autofillIdOf = (viewId) => {
  const id = vm.allocateRawObject('Landroid/view/autofill/AutofillId;');
  id.$peer = { vm, viewId };
  return id;
};
assert.ok(call(ACTV, 'findViewByAutofillIdTraversal(Landroid/view/autofill/AutofillId;)Landroid/view/View;',
  act, [autofillIdOf(11)]).$view === autofillChild);
assert.ok(call(ACTV, 'autofillClientFindViewByAutofillIdTraversal(Landroid/view/autofill/AutofillId;)Landroid/view/View;',
  act, [autofillIdOf(12)]).$view === hiddenChild);
const foundViews = call(ACTV,
  'autofillClientFindViewsByAutofillIdTraversal([Landroid/view/autofill/AutofillId;)[Landroid/view/View;',
  act, [vm.newArray('[Landroid/view/autofill/AutofillId;', 2, [autofillIdOf(11), autofillIdOf(12)])]);
assert.ok(foundViews.$data[0].$view === autofillChild);
assert.ok(foundViews.$data[1].$view === hiddenChild);
const visibility = call(ACTV,
  'autofillClientGetViewVisibility([Landroid/view/autofill/AutofillId;)[Z',
  act, [vm.newArray('[Landroid/view/autofill/AutofillId;', 2, [autofillIdOf(11), autofillIdOf(12)])]);
assert.equal(visibility.$data[0], true);
assert.equal(visibility.$data[1], false);
assert.ok(call(ACTV, 'autofillClientFindViewByAccessibilityIdTraversal(II)Landroid/view/View;',
  act, [55, 0]).$view === autofillChild);

// 填充 UI 的显示/隐藏走 presenter 回调
const presenterCalls = [];
const fillPresenter = {
  showFillUi: (view, rect, width, height, shown) => presenterCalls.push(['show', width, height, shown]),
  hideFillUi: (binder) => presenterCalls.push(['hide', binder]),
};
assert.ok(call(ACTV,
  'autofillClientRequestShowFillUi(Landroid/view/View;IILandroid/graphics/Rect;Landroid/view/autofill/IAutofillWindowPresenter;)Z',
  act, [{ $view: autofillChild }, 120, 40, null, fillPresenter]));
assert.deepEqual(presenterCalls[0], ['show', 120, 40, true]);
assert.ok(call(ACTV, 'autofillClientIsFillUiShowing()Z', act));
assert.ok(call(ACTV, 'autofillClientRequestHideFillUi()Z', act));
assert.deepEqual(presenterCalls[1], ['hide', null]);
assert.equal(call(ACTV, 'autofillClientIsFillUiShowing()Z', act), false);

// 认证与未处理按键都落到真实状态
let authenticateCall = null;
call(ACTV, 'autofillClientAuthenticate(ILandroid/content/IntentSender;Landroid/content/Intent;Z)V',
  act, [7, { sendIntent: (context, code, intent) => { authenticateCall = { code, intent }; } }, null, true]);
assert.equal(authenticateCall.code, 2);
assert.equal(act.$autofillAuthentication.requestId, 7);
assert.equal(act.$autofillAuthentication.fillInIntent, true);
const unhandledKey = { $peer: { keyCode: 4 } };
call(ACTV, 'autofillClientDispatchUnhandledKey(Landroid/view/View;Landroid/view/KeyEvent;)V',
  act, [{ $view: autofillChild }, unhandledKey]);
assert.ok(act.$lastAutofillUnhandledKey.event === unhandledKey);

// 窗口 / 转场 / ActivityOptions / 远程动画 / 翻译状态
call(ACTV, 'setPersistent(Z)V', act, [true]);
assert.equal(act.$persistent, true);
call(ACTV, 'onBackgroundVisibleBehindChanged(Z)V', act, [true]);
assert.ok(call(ACTV, 'isBackgroundVisibleBehind()Z', act));
call(ACTV, 'setOverlayWithDecorCaptionEnabled(Z)V', act, [true]);
assert.ok(call(ACTV, 'isOverlayWithDecorCaptionEnabled()Z', act));
call(ACTV, 'setDisablePreviewScreenshots(Z)V', act, [true]);
assert.equal(act.$disablePreviewScreenshots, true);
let translucentCallback = null;
assert.ok(call(ACTV,
  'convertToTranslucent(Landroid/app/Activity$TranslucentConversionListener;Landroid/app/ActivityOptions;)Z',
  act, [{ onTranslucentConversionComplete: (activity, complete) => { translucentCallback = { activity, complete }; } }, null]));
assert.ok(translucentCallback.activity === actObject);
assert.equal(translucentCallback.complete, true);
assert.equal(act.$translucent, true);
call(ACTV, 'convertFromTranslucent()V', act);
assert.equal(act.$translucent, false);
call(ACTV, 'onNewActivityOptions(Landroid/app/ActivityOptions;)V', act, [{ $peer: {} }]);
assert.ok(act.$activityOptions);
call(ACTV, 'registerRemoteAnimations(Landroid/view/RemoteAnimationDefinition;)V', act, [{ $peer: {} }]);
assert.ok(act.$remoteAnimationDefinition);
call(ACTV, 'unregisterRemoteAnimations()V', act);
assert.equal(act.$remoteAnimationDefinition, null);
call(ACTV,
  'updateUiTranslationState(ILandroid/view/translation/TranslationSpec;Landroid/view/translation/TranslationSpec;Ljava/util/List;Landroid/view/translation/UiTranslationSpec;)V',
  act, [2, null, null, null, null]);
assert.equal(act.$uiTranslation.state, 2);

// managedQuery 走 ContentResolver 并把游标纳入托管列表
const CR = 'Landroid/content/ContentResolver;';
const crQueryKey = 'query(Landroid/net/Uri;[Ljava/lang/String;Ljava/lang/String;[Ljava/lang/String;Ljava/lang/String;)Landroid/database/Cursor;';
const originalQuery = defOf(CR).methods.get(crQueryKey);
const fakeCursor = { $peer: { rows: 2 } };
defOf(CR).methods.set(crQueryKey, () => fakeCursor);
const managed = call(ACTV, 'managedQuery(Landroid/net/Uri;[Ljava/lang/String;Ljava/lang/String;Ljava/lang/String;)Landroid/database/Cursor;',
  act, [null, null, null, null]);
assert.ok(managed === fakeCursor);
assert.equal(act.$managedCursors.length, 1);
call(ACTV, 'stopManagingCursor(Landroid/database/Cursor;)V', act, [fakeCursor]);
assert.equal(act.$managedCursors.length, 0);
defOf(CR).methods.set(crQueryKey, originalQuery);

// 跨用户启动：launchedFrom 与 resumed 都落到真实 Activity 上
vm.registry.registerNative(new NativeClassDef('Lcom/demo/ChildActivity;', { super: 'Landroid/app/Activity;' }));
const childIntent = vm.instantiate('Landroid/content/Intent;', []);
childIntent.$peer.className = 'com.demo.ChildActivity';
call(ACTV, 'startActivityAsCaller(Landroid/content/Intent;Landroid/os/Bundle;Landroid/os/IBinder;ZI)V',
  act, [childIntent, null, null, false, 3]);
const childPeer = vm.registry.getPeer(vm.activity, vm.activityDescriptor);
assert.equal(call(ACTV, 'getLaunchedFromUid()I', childPeer), 10000 + 3 * 100000);
assert.equal(call(ACTV, 'getLaunchedFromPackage()Ljava/lang/String;', childPeer), 'com.example');
assert.ok(call(ACTV, 'isResumed()Z', childPeer));
assert.ok(call(ACTV, 'autofillClientIsVisibleForAutofill()Z', childPeer));
assert.equal(call(ACTV, 'isResumed()Z', act), false);

const user2 = vm.allocateRawObject('Landroid/os/UserHandle;');
user2.$peer = { vm, id: 2 };
const childIntent2 = vm.instantiate('Landroid/content/Intent;', []);
childIntent2.$peer.className = 'com.demo.ChildActivity';
const startedUser2 = call(ACTV, 'startActivityForResultAsUser(Landroid/content/Intent;ILandroid/os/UserHandle;)V',
  act, [childIntent2, 9, user2]);
const user2Peer = vm.registry.getPeer(startedUser2, vm.activityDescriptor);
assert.equal(call(ACTV, 'getLaunchedFromUid()I', user2Peer), 10000 + 2 * 100000);
assert.equal(user2Peer.$launchRequest.requestCode, 9);
assert.equal(user2Peer.$launchRequest.userId, 2);
assert.ok(call(ACTV, 'isResumed()Z', user2Peer));
assert.equal(call(ACTV, 'isResumed()Z', childPeer), false);

// onWindowDismissed(finishTask=true) 会真正结束 Activity
call(ACTV, 'onWindowDismissed(ZZ)V', act, [true, true]);
assert.equal(act.finished, true);
assert.equal(act.$windowDismissed.finishTask, true);

/* 32. LocationManager：用户维度开关、Controller、位置注入与 GNSS 回调 */
const LM = 'Landroid/location/LocationManager;';
const lmPeer = vm.getSystemService('location').$peer;
const user0 = vm.allocateRawObject('Landroid/os/UserHandle;');
user0.$peer = { vm, id: 0 };
const user10 = vm.allocateRawObject('Landroid/os/UserHandle;');
user10.$peer = { vm, id: 10 };

// 用户维度位置开关
call(LM, 'setLocationEnabledForUser(ZLandroid/os/UserHandle;)V', lmPeer, [false, user10]);
assert.equal(call(LM, 'isLocationEnabledForUser(Landroid/os/UserHandle;)Z', lmPeer, [user10]), false);
call(LM, 'setLocationEnabledForUser(ZLandroid/os/UserHandle;)V', lmPeer, [true, user0]);
assert.equal(call(LM, 'isLocationEnabledForUser(Landroid/os/UserHandle;)Z', lmPeer, [user0]), true);

// Provider 用户维度开关
assert.equal(call(LM, 'isProviderEnabledForUser(Ljava/lang/String;Landroid/os/UserHandle;)Z', lmPeer, ['gps', user0]), true);
assert.equal(call(LM, 'setProviderEnabledForUser(Ljava/lang/String;ZLandroid/os/UserHandle;)Z',
  lmPeer, ['gps', false, user10]), true);
assert.equal(call(LM, 'isProviderEnabledForUser(Ljava/lang/String;Landroid/os/UserHandle;)Z', lmPeer, ['gps', user10]), false);
assert.equal(call(LM, 'isProviderEnabledForUser(Ljava/lang/String;Landroid/os/UserHandle;)Z', lmPeer, ['gps', user0]), true);
assert.equal(call(LM, 'isProviderEnabledForUser(Ljava/lang/String;Landroid/os/UserHandle;)Z', lmPeer, ['unknown', user0]), false);

// Controller 包与 ADAS GNSS
call(LM, 'setExtraLocationControllerPackage(Ljava/lang/String;)V', lmPeer, ['com.ctrl']);
assert.equal(call(LM, 'getExtraLocationControllerPackage()Ljava/lang/String;', lmPeer), 'com.ctrl');
call(LM, 'setExtraLocationControllerPackageEnabled(Z)V', lmPeer, [true]);
assert.equal(call(LM, 'isExtraLocationControllerPackageEnabled()Z', lmPeer), true);
call(LM, 'setLocationControllerExtraPackage(Ljava/lang/String;)V', lmPeer, ['com.ctrl2']);
assert.equal(lmPeer.$locationControllerExtraPackage, 'com.ctrl2');
call(LM, 'setLocationControllerExtraPackageEnabled(Z)V', lmPeer, [true]);
assert.equal(lmPeer.$locationControllerExtraPackageEnabled, true);
call(LM, 'setAdasGnssLocationEnabled(Z)V', lmPeer, [true]);
assert.equal(call(LM, 'isAdasGnssLocationEnabled()Z', lmPeer), true);

// 白名单 / allowlist
vm.$backgroundThrottlingWhitelist = ['com.a'];
assert.deepEqual(Array.from(call(LM, 'getBackgroundThrottlingWhitelist()[Ljava/lang/String;', lmPeer).$data), ['com.a']);
vm.$ignoreSettingsWhitelist = ['com.b'];
assert.deepEqual(Array.from(call(LM, 'getIgnoreSettingsWhitelist()[Ljava/lang/String;', lmPeer).$data), ['com.b']);
const allowlist = call(LM, 'getIgnoreSettingsAllowlist()Landroid/os/PackageTagsList;', lmPeer);
assert.deepEqual(allowlist.$peer.packages, ['com.b']);

// Provider 包归属
assert.equal(call(LM, 'isProviderPackage(Ljava/lang/String;)Z', lmPeer, ['android']), 1);
assert.equal(call(LM, 'isProviderPackage(Ljava/lang/String;)Z', lmPeer, ['com.example']), 0);
assert.equal(call(LM, 'isProviderPackage(Ljava/lang/String;Ljava/lang/String;)Z', lmPeer, ['android', 'gps']), 1);
assert.equal(call(LM, 'isProviderPackage(Ljava/lang/String;Ljava/lang/String;Ljava/lang/String;)Z',
  lmPeer, ['android', 'network', 'com.example']), 1);
assert.deepEqual(call(LM, 'getProviderPackages(Ljava/lang/String;)Ljava/util/List;', lmPeer, ['gps']).$peer.items,
  ['android']);
assert.deepEqual(call(LM, 'getProviderPackages(Ljava/lang/String;)Ljava/util/List;', lmPeer, ['nope']).$peer.items,
  []);

// injectLocation 分发到真实监听器并成为最后位置
const receivedLocations = [];
lmPeer.listeners = new Map([['probe', {
  listener: { onLocationChanged: (location) => receivedLocations.push(location) },
}]]);
const injectedLocation = vm.allocateRawObject('Landroid/location/Location;');
injectedLocation.$peer = { vm, latitude: 1.5, longitude: 2.5 };
assert.equal(call(LM, 'injectLocation(Landroid/location/Location;)Z', lmPeer, [injectedLocation]), true);
assert.ok(receivedLocations[0] === injectedLocation);
assert.ok(call(LM, 'getLastLocation()Landroid/location/Location;', lmPeer) === injectedLocation);
assert.ok(call(LM, 'getLastKnownLocation(Ljava/lang/String;Landroid/location/LastLocationRequest;)Landroid/location/Location;',
  lmPeer, ['gps', null]) === injectedLocation);
assert.equal(call(LM, 'injectLocation(Landroid/location/Location;)Z', lmPeer, [null]), false);
call(LM,
  'getCurrentLocation(Landroid/location/LocationRequest;Landroid/os/CancellationSignal;Ljava/util/concurrent/Executor;Ljava/util/function/Consumer;)V',
  lmPeer, [{ $peer: { provider: 'gps' } }, null, null, { accept: () => {} }]);

// GNSS 回调注册 / 注销
const gnssCallback = { $peer: {} };
assert.equal(call(LM, 'addGpsMeasurementListener(Landroid/location/GpsMeasurementsEvent$Listener;)Z',
  lmPeer, [gnssCallback]), 1);
assert.equal(call(LM, 'addGpsMeasurementListener(Landroid/location/GpsMeasurementsEvent$Listener;)Z',
  lmPeer, [gnssCallback]), 0);
call(LM, 'removeGpsMeasurementListener(Landroid/location/GpsMeasurementsEvent$Listener;)V', lmPeer, [gnssCallback]);
assert.equal(lmPeer.$gpsMeasurements.size, 0);
assert.equal(call(LM,
  'registerGnssMeasurementsCallback(Landroid/location/GnssRequest;Ljava/util/concurrent/Executor;Landroid/location/GnssMeasurementsEvent$Callback;)Z',
  lmPeer, [null, null, gnssCallback]), 1);
call(LM, 'injectGnssMeasurementCorrections(Landroid/location/GnssMeasurementCorrections;)V', lmPeer, [{ $peer: {} }]);
assert.ok(lmPeer.$lastGnssCorrections);
assert.equal(call(LM, 'addGpsNavigationMessageListener(Landroid/location/GpsNavigationMessageEvent$Listener;)Z',
  lmPeer, [gnssCallback]), 1);
call(LM, 'removeGpsNavigationMessageListener(Landroid/location/GpsNavigationMessageEvent$Listener;)V',
  lmPeer, [gnssCallback]);
assert.equal(lmPeer.$gpsNavigationMessages.size, 0);

// Provider 请求变化监听器
const providerRequestListener = { onProviderRequestChanged: () => {} };
call(LM, 'addProviderRequestChangedListener(Ljava/util/concurrent/Executor;Landroid/location/provider/ProviderRequest$ChangedListener;)V',
  lmPeer, [null, providerRequestListener]);
assert.equal(lmPeer.$providerRequestListeners.has(providerRequestListener), true);
call(LM, 'removeProviderRequestChangedListener(Landroid/location/provider/ProviderRequest$ChangedListener;)V',
  lmPeer, [providerRequestListener]);
assert.equal(lmPeer.$providerRequestListeners.has(providerRequestListener), false);

// 批量定位回调
assert.equal(call(LM, 'getGnssBatchSize()I', lmPeer), 0);
const batchDeliveries = [];
const batchCallback = { onLocationBatch: (locations) => batchDeliveries.push(locations) };
assert.equal(call(LM,
  'registerGnssBatchedLocationCallback(JZLandroid/location/BatchedLocationCallback;Landroid/os/Handler;)Z',
  lmPeer, [1000, false, batchCallback, null]), true);
assert.equal(call(LM,
  'registerGnssBatchedLocationCallback(JZLandroid/location/BatchedLocationCallback;Landroid/os/Handler;)Z',
  lmPeer, [1000, false, batchCallback, null]), false);
call(LM, 'flushGnssBatch()V', lmPeer);
assert.equal(batchDeliveries.length, 1);
assert.ok(lmPeer.$lastBatchFlush > 0);
assert.equal(call(LM, 'unregisterGnssBatchedLocationCallback(Landroid/location/BatchedLocationCallback;)Z',
  lmPeer, [batchCallback]), true);
assert.equal(call(LM, 'unregisterGnssBatchedLocationCallback(Landroid/location/BatchedLocationCallback;)Z',
  lmPeer, [batchCallback]), false);

// 静态缓存失效
stat(LM, 'invalidateLocalLocationEnabledCaches()V');
assert.equal(vm.$locationEnabledCacheVersion, 1);
stat(LM, 'disableLocalLocationEnabledCaches()V');
assert.equal(vm.$localLocationEnabledCachesDisabled, true);
assert.equal(call(LM, 'isLocationEnabledForUser(Landroid/os/UserHandle;)Z', lmPeer, [user10]), false);

/* 33. AccessibilityManager：客户端、状态监听、窗口与 Service 连接 */
{
const AM = 'Landroid/view/accessibility/AccessibilityManager;';
const amObject = vm.getSystemService('accessibility');
const amPeer = amObject.$peer;
assert.ok(stat(AM, 'getInstance(Landroid/content/Context;)Landroid/view/accessibility/AccessibilityManager;',
  [vm.contextObject]) === amObject);

// 惰性状态：裸 peer 也能注册监听（回归此前直接访问 $stateListeners 的缺陷）
const amStateListener = { $peer: {} };
assert.equal(call(AM, 'addAccessibilityStateChangeListener(Landroid/view/accessibility/AccessibilityManager$AccessibilityStateChangeListener;)Z',
  amPeer, [amStateListener]), 1);
assert.equal(call(AM, 'removeAccessibilityStateChangeListener(Landroid/view/accessibility/AccessibilityManager$AccessibilityStateChangeListener;)Z',
  amPeer, [amStateListener]), 1);
assert.equal(call(AM, 'addTouchExplorationStateChangeListener(Landroid/view/accessibility/AccessibilityManager$TouchExplorationStateChangeListener;)Z',
  amPeer, [amStateListener]), 1);
call(AM, 'addTouchExplorationStateChangeListener(Landroid/view/accessibility/AccessibilityManager$TouchExplorationStateChangeListener;Landroid/os/Handler;)V',
  amPeer, [amStateListener, null]);
assert.equal(amPeer.$touchListeners.size, 1);

// 客户端与 Handler.Callback 稳定复用
const amClient = call(AM, 'getClient()Landroid/view/accessibility/IAccessibilityManagerClient;', amPeer);
assert.ok(call(AM, 'getClient()Landroid/view/accessibility/IAccessibilityManagerClient;', amPeer) === amClient);
assert.equal(call(AM, 'removeClient()Z', amPeer), true);
assert.equal(call(AM, 'removeClient()Z', amPeer), false);
assert.ok(call(AM, 'getClient()Landroid/view/accessibility/IAccessibilityManagerClient;', amPeer) !== amClient);
assert.ok(call(AM, 'getCallback()Landroid/os/Handler$Callback;', amPeer)
  === call(AM, 'getCallback()Landroid/os/Handler$Callback;', amPeer));

// 高对比度 / 服务状态 / 追踪 / 策略 / 音量流
assert.equal(call(AM, 'isHighTextContrastEnabled()Z', amPeer), false);
call(AM, 'addHighTextContrastStateChangeListener(Landroid/view/accessibility/AccessibilityManager$HighTextContrastChangeListener;Landroid/os/Handler;)V',
  amPeer, [amStateListener, null]);
assert.equal(amPeer.$highTextContrastListeners.size, 1);
call(AM, 'removeHighTextContrastStateChangeListener(Landroid/view/accessibility/AccessibilityManager$HighTextContrastChangeListener;)V',
  amPeer, [amStateListener]);
assert.equal(amPeer.$highTextContrastListeners.size, 0);
call(AM, 'addAccessibilityServicesStateChangeListener(Landroid/view/accessibility/AccessibilityManager$AccessibilityServicesStateChangeListener;Landroid/os/Handler;)V',
  amPeer, [amStateListener, null]);
assert.equal(amPeer.$servicesStateListeners.size, 1);
call(AM, 'removeAccessibilityServicesStateChangeListener(Landroid/view/accessibility/AccessibilityManager$AccessibilityServicesStateChangeListener;)V',
  amPeer, [amStateListener]);
assert.equal(amPeer.$servicesStateListeners.size, 0);
assert.equal(call(AM, 'isAccessibilityTracingEnabled()Z', amPeer), false);
call(AM, 'setAccessibilityPolicy(Landroid/view/accessibility/AccessibilityManager$AccessibilityPolicy;)V', amPeer, [{ $peer: {} }]);
assert.ok(amPeer.$accessibilityPolicy);
assert.equal(call(AM, 'isAccessibilityVolumeStreamActive()Z', amPeer), false);

// RequestPreparer 按 accessibility id 索引
const preparer = { $peer: { accessibilityViewId: 9 } };
call(AM, 'addAccessibilityRequestPreparer(Landroid/view/accessibility/AccessibilityRequestPreparer;)V', amPeer, [preparer]);
assert.ok(call(AM, 'getRequestPreparersForAccessibilityId(I)Ljava/util/List;', amPeer, [9]).$peer.items[0] === preparer);
call(AM, 'removeAccessibilityRequestPreparer(Landroid/view/accessibility/AccessibilityRequestPreparer;)V', amPeer, [preparer]);
assert.equal(call(AM, 'getRequestPreparersForAccessibilityId(I)Ljava/util/List;', amPeer, [9]).$peer.items.length, 0);

// 动作统计 / 指纹手势 / 窗口 id / 嵌入式层级
call(AM, 'notifyPerformingAction(I)V', amPeer, [5]);
call(AM, 'notifyPerformingAction(I)V', amPeer, [5]);
assert.equal(amPeer.$performingActions.get(5), 2);
assert.equal(call(AM, 'sendFingerprintGesture(I)Z', amPeer, [3]), false);
assert.equal(amPeer.$lastFingerprintGesture, 3);
const windowToken = vm.allocateRawObject('Landroid/os/IBinder;');
windowToken.$peer = { vm, label: 'window' };
assert.equal(call(AM, 'getAccessibilityWindowId(Landroid/os/IBinder;)I', amPeer, [windowToken]), -1);
amPeer.$accessibilityWindowIds.set(windowToken, 42);
assert.equal(call(AM, 'getAccessibilityWindowId(Landroid/os/IBinder;)I', amPeer, [windowToken]), 42);
const parentToken = vm.allocateRawObject('Landroid/os/IBinder;');
parentToken.$peer = { vm, label: 'parent' };
call(AM, 'associateEmbeddedHierarchy(Landroid/os/IBinder;Landroid/os/IBinder;)V', amPeer, [parentToken, windowToken]);
assert.ok(amPeer.$embeddedAssociations.get(windowToken) === parentToken);
call(AM, 'disassociateEmbeddedHierarchy(Landroid/os/IBinder;)V', amPeer, [windowToken]);
assert.equal(amPeer.$embeddedAssociations.has(windowToken), false);

// Service 信息查找（当前 VM 无清单服务）
const serviceComponent = vm.allocateRawObject('Landroid/content/ComponentName;');
serviceComponent.$peer = { vm, pkg: 'com.example', cls: 'com.example.A11y' };
assert.equal(call(AM,
  'getInstalledServiceInfoWithComponentName(Landroid/content/ComponentName;)Landroid/accessibilityservice/AccessibilityServiceInfo;',
  amPeer, [serviceComponent]), null);
assert.equal(stat(AM, 'getInstalledAccessibilityShortcutListAsUser(Landroid/content/Context;I)Ljava/util/List;',
  [vm.contextObject, 0]).$peer.items.length, 0);

// 交互连接登记与移除
const iWindow = { $peer: { token: windowToken } };
const connection = { $peer: {} };
assert.equal(call(AM,
  'addAccessibilityInteractionConnection(Landroid/view/IWindow;Landroid/os/IBinder;Ljava/lang/String;Landroid/view/accessibility/IAccessibilityInteractionConnection;)I',
  amPeer, [iWindow, windowToken, 'com.example', connection]), 1);
assert.equal(call(AM,
  'addAccessibilityInteractionConnection(Landroid/view/IWindow;Landroid/os/IBinder;Ljava/lang/String;Landroid/view/accessibility/IAccessibilityInteractionConnection;)I',
  amPeer, [iWindow, windowToken, 'com.example', connection]), 2);
assert.equal(amPeer.$interactionConnections.size, 2);
call(AM, 'removeAccessibilityInteractionConnection(Landroid/view/IWindow;)V', amPeer, [iWindow]);
assert.equal(amPeer.$interactionConnections.size, 0);

// 快捷方式 / 系统 Action / 无障碍按钮 / 连接对象
call(AM, 'performAccessibilityShortcut()V', amPeer);
assert.equal(amPeer.$lastAccessibilityShortcut, null);
call(AM, 'performAccessibilityShortcut(Ljava/lang/String;)V', amPeer, ['com.example/Shortcut']);
assert.equal(amPeer.$lastAccessibilityShortcut, 'com.example/Shortcut');
const remoteAction = { $peer: {} };
call(AM, 'registerSystemAction(Landroid/app/RemoteAction;I)V', amPeer, [remoteAction, 7]);
assert.ok(amPeer.$systemActions.get(7) === remoteAction);
call(AM, 'unregisterSystemAction(I)V', amPeer, [7]);
assert.equal(amPeer.$systemActions.has(7), false);
call(AM, 'notifyAccessibilityButtonClicked(I)V', amPeer, [0]);
call(AM, 'notifyAccessibilityButtonClicked(ILjava/lang/String;)V', amPeer, [0, 'com.example/Button']);
assert.equal(amPeer.$accessibilityButtonClicks.length, 2);
assert.equal(amPeer.$accessibilityButtonClicks[1].target, 'com.example/Button');
call(AM, 'notifyAccessibilityButtonVisibilityChanged(Z)V', amPeer, [true]);
assert.equal(amPeer.$accessibilityButtonVisible, true);
const pipConnection = { $peer: {} };
call(AM, 'setPictureInPictureActionReplacingConnection(Landroid/view/accessibility/IAccessibilityInteractionConnection;)V',
  amPeer, [pipConnection]);
assert.ok(amPeer.$pipActionReplacingConnection === pipConnection);
const magnificationConnection = { $peer: {} };
call(AM, 'setWindowMagnificationConnection(Landroid/view/accessibility/IWindowMagnificationConnection;)V',
  amPeer, [magnificationConnection]);
assert.ok(amPeer.$windowMagnificationConnection === magnificationConnection);
amPeer.$accessibilityShortcutTargets = ['com.example/Shortcut'];
assert.deepEqual(call(AM, 'getAccessibilityShortcutTargets(I)Ljava/util/List;', amPeer, [0]).$peer.items,
  ['com.example/Shortcut']);

// 两个隐藏构造器写入 context/service/handler/userId
const amCtor = new (defOf(AM).ctor)(vm);
call(AM, '<init>(Landroid/content/Context;Landroid/view/accessibility/IAccessibilityManager;I)V',
  amCtor, [{ $peer: {} }, { $peer: {} }, 10]);
assert.equal(amCtor.userId, 10);
const amCtor2 = new (defOf(AM).ctor)(vm);
call(AM, '<init>(Landroid/content/Context;Landroid/os/Handler;Landroid/view/accessibility/IAccessibilityManager;IZ)V',
  amCtor2, [{ $peer: {} }, { $peer: {} }, { $peer: {} }, 0, true]);
assert.equal(amCtor2.automatic, true);
}

/* 34. AssetManager：路径 cookie、ApkAssets、资源日志与 XML / FD 流 */
{
const AMgr = 'Landroid/content/res/AssetManager;';
const assetHost = {
  assets: new Map([
    ['hello.txt', { bytes: new Uint8Array([104, 105]) }],
    ['res/xml/config.xml', { bytes: new Uint8Array([3, 0, 8, 0]) }],
  ]),
  readBytes(path) {
    const entry = this.assets.get(path);
    if (!entry) throw new Error('missing');
    return entry.bytes;
  },
  list(path = '') {
    const prefix = String(path).replace(/^\/+|\/+$/g, '');
    return [...this.assets.keys()]
      .filter((key) => key.startsWith(prefix))
      .map((key) => key.slice(prefix.length).replace(/^\//, ''));
  },
};

// 普通 / non-asset 流都读取真实字节
const assetStream = call(AMgr, 'open(Ljava/lang/String;I)Ljava/io/InputStream;', assetHost, ['hello.txt', 1]);
assert.equal(assetStream.data[0], 104);
assert.equal(call(AMgr, 'open(Ljava/lang/String;)Ljava/io/InputStream;', assetHost, ['hello.txt']).data[1], 105);
for (const key of [
  'openNonAsset(Ljava/lang/String;)Ljava/io/InputStream;',
  'openNonAsset(Ljava/lang/String;I)Ljava/io/InputStream;',
  'openNonAsset(ILjava/lang/String;)Ljava/io/InputStream;',
  'openNonAsset(ILjava/lang/String;I)Ljava/io/InputStream;',
]) {
  const stream = call(AMgr, key, assetHost, key.includes('ILjava') ? [0, 'hello.txt', 1] : key.includes('Ljava/lang/String;I')
    ? ['hello.txt', 1] : ['hello.txt']);
  assert.equal(stream.data[0], 104);
}
assert.deepEqual(Array.from(call(AMgr, 'list(Ljava/lang/String;)[Ljava/lang/String;', assetHost, [''])),
  ['hello.txt', 'res/xml/config.xml']);

// AssetFileDescriptor 带真实长度；XML 解析失败时回退空根
const assetFd = call(AMgr, 'openNonAssetFd(Ljava/lang/String;)Landroid/content/res/AssetFileDescriptor;',
  assetHost, ['hello.txt']);
assert.equal(assetFd.$peer.length, 2);
assert.equal(assetFd.$peer.path, 'hello.txt');
assert.equal(call(AMgr, 'openNonAssetFd(ILjava/lang/String;)Landroid/content/res/AssetFileDescriptor;',
  assetHost, [0, 'hello.txt']).$peer.length, 2);
assert.equal(call(AMgr, 'openFd(Ljava/lang/String;)Landroid/content/res/AssetFileDescriptor;',
  assetHost, ['hello.txt']).$peer.length, 2);
const xmlParser = call(AMgr, 'openXmlResourceParser(Ljava/lang/String;)Landroid/content/res/XmlResourceParser;',
  assetHost, ['res/xml/config.xml']);
assert.ok(xmlParser.$parserState);
assert.ok(call(AMgr, 'openXmlResourceParser(ILjava/lang/String;)Landroid/content/res/XmlResourceParser;',
  assetHost, [0, 'res/xml/config.xml']).$parserState);
assert.throws(() => call(AMgr, 'openNonAsset(Ljava/lang/String;)Ljava/io/InputStream;', assetHost, ['nope.txt']),
  /missing/);

// 路径 cookie 与 ApkAssets
assert.equal(call(AMgr, 'addAssetPath(Ljava/lang/String;)I', assetHost, ['/data/app/base.apk']), 0);
assert.equal(call(AMgr, 'addAssetPath(Ljava/lang/String;)I', assetHost, ['/data/app/base.apk']), 0);
assert.equal(call(AMgr, 'addAssetPathAsSharedLibrary(Ljava/lang/String;)I', assetHost, ['/data/app/lib.apk']), 1);
assert.equal(call(AMgr, 'addOverlayPath(Ljava/lang/String;)I', assetHost, ['/data/app/overlay.apk']), 2);
assert.deepEqual(Array.from(call(AMgr, 'getApkPaths()[Ljava/lang/String;', assetHost).$data),
  ['/data/app/base.apk', '/data/app/lib.apk', '/data/app/overlay.apk']);
assert.equal(call(AMgr, 'findCookieForPath(Ljava/lang/String;)I', assetHost, ['/data/app/lib.apk']), 1);
assert.equal(call(AMgr, 'findCookieForPath(Ljava/lang/String;)I', assetHost, ['/nope.apk']), -1);
const apkAssets = [{ $peer: { name: 'base' } }];
call(AMgr, 'setApkAssets([Landroid/content/res/ApkAssets;Z)V', assetHost,
  [vm.newArray('[Landroid/content/res/ApkAssets;', 1, apkAssets), true]);
assert.ok(call(AMgr, 'getApkAssets()[Landroid/content/res/ApkAssets;', assetHost).$data[0] === apkAssets[0]);
assert.deepEqual(call(AMgr, 'getLoaders()Ljava/util/List;', assetHost).$peer.items, ['assets']);

// Locale / 配置 / 包 id / Overlayable / 解析日志
call(AMgr, 'setConfiguration(IILjava/lang/String;IIIIIIIIIIIIIII)V', assetHost,
  [310, 260, 'zh-CN', 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15]);
assert.deepEqual(Array.from(call(AMgr, 'getLocales()[Ljava/lang/String;', assetHost).$data), ['zh-CN']);
assert.deepEqual(Array.from(call(AMgr, 'getNonSystemLocales()[Ljava/lang/String;', assetHost).$data), ['zh-CN']);
assert.equal(assetHost.$configuration.values.length, 15);
assetHost.$assignedPackages = new Map([[0x7f, 'com.example']]);
const assigned = call(AMgr, 'getAssignedPackageIdentifiers()Landroid/util/SparseArray;', assetHost);
assert.equal(assigned.$peer.entries.get(0x7f), 'com.example');
assert.equal(call(AMgr, 'getAssignedPackageIdentifiers(ZZ)Landroid/util/SparseArray;', assetHost, [true, false])
  .$peer.entries.get(0x7f), 'com.example');
assetHost.$overlayableMap = new Map([['com.example', new Map([['btn', 'public']])]]);
assert.equal(call(AMgr, 'getOverlayableMap(Ljava/lang/String;)Ljava/util/Map;', assetHost, ['com.example'])
  .$peer.map.get('btn'), 'public');
assert.equal(call(AMgr, 'getOverlayablesToString(Ljava/lang/String;)Ljava/lang/String;', assetHost, ['com.example']),
  'btn=public');
assert.equal(call(AMgr, 'getOverlayablesToString(Ljava/lang/String;)Ljava/lang/String;', assetHost, ['other']), '');
call(AMgr, 'setResourceResolutionLoggingEnabled(Z)V', assetHost, [true]);
assert.equal(assetHost.$resourceResolutionLogging, true);
assert.equal(call(AMgr, 'getLastResourceResolution()Ljava/lang/String;', assetHost), null);
assetHost.$lastResourceResolution = '0x7f010001 -> @color/x';
assert.equal(call(AMgr, 'getLastResourceResolution()Ljava/lang/String;', assetHost), '0x7f010001 -> @color/x');

// 表分配 / finalize / 新鲜度 / 关闭
assert.equal(call(AMgr, 'containsAllocatedTable()Z', assetHost), false);
assetHost.$containsAllocatedTable = true;
assert.equal(call(AMgr, 'containsAllocatedTable()Z', assetHost), true);
assert.equal(call(AMgr, 'isUpToDate()Z', assetHost), true);
call(AMgr, 'finalize()V', assetHost);
assert.equal(assetHost.$finalized, true);
call(AMgr, 'close()V', assetHost);
assert.equal(assetHost.$closed, true);

// 静态接口
assert.equal(typeof stat(AMgr, 'getGlobalAssetCount()I'), 'number');
assert.equal(typeof stat(AMgr, 'getAssetAllocations()Ljava/lang/String;'), 'string');
assert.equal(typeof stat(AMgr, 'getGlobalAssetManagerCount()I'), 'number');
const systemAssets = stat(AMgr, 'getSystem()Landroid/content/res/AssetManager;');
assert.ok(systemAssets === stat(AMgr, 'getSystem()Landroid/content/res/AssetManager;'));
stat(AMgr, 'createSystemAssetsInZygoteLocked(ZLjava/lang/String;)V', [true, '/system/framework/framework-res.apk']);
assert.equal(vm.$systemAssetsCreated.path, '/system/framework/framework-res.apk');
}

/* 35. MotionEvent：拷贝 / 变换 / 分割 / 批量与 Parcel 往返 */
{
const ME = 'Landroid/view/MotionEvent;';
const makeEvent = (downTime, eventTime, action, x, y, edgeFlags = 0) =>
  stat(ME, 'obtain(JJIFFI)Landroid/view/MotionEvent;', [downTime, eventTime, action, x, y, edgeFlags]);
const event = makeEvent(100, 200, 0, 10, 20, 3);
const eventPeer = event.$peer;
assert.equal(call(ME, 'getId()I', eventPeer), 0);

// copy 独立于原事件
const copiedEvent = call(ME, 'copy()Landroid/view/MotionEvent;', eventPeer);
assert.ok(copiedEvent !== event && copiedEvent.$peer !== eventPeer);
call(ME, 'setLocation(FF)V', copiedEvent.$peer, [1, 2]);
assert.equal(eventPeer.x, 10);

// scale / display / touch 判定 / 标志位
call(ME, 'scale(F)V', eventPeer, [2]);
assert.equal(eventPeer.x, 20);
assert.equal(eventPeer.rawX, 20);
assert.equal(eventPeer.pointerXs[0], 20);
call(ME, 'setDisplayId(I)V', eventPeer, [3]);
assert.equal(call(ME, 'getDisplayId()I', eventPeer), 3);
assert.equal(call(ME, 'isTouchEvent()Z', eventPeer), true);
const hoverEvent = makeEvent(0, 0, 7, 0, 0);
assert.equal(call(ME, 'isTouchEvent()Z', hoverEvent.$peer), false);
hoverEvent.$peer.source = 0x1000;
assert.equal(call(ME, 'isTouchEvent()Z', hoverEvent.$peer), true);
call(ME, 'setTainted(Z)V', eventPeer, [true]);
assert.equal(call(ME, 'isTainted()Z', eventPeer), true);
call(ME, 'setTargetAccessibilityFocus(Z)V', eventPeer, [true]);
assert.equal(call(ME, 'isTargetAccessibilityFocus()Z', eventPeer), true);
call(ME, 'setHoverExitPending(Z)V', eventPeer, [true]);
assert.equal(call(ME, 'isHoverExitPending()Z', eventPeer), true);

// 时间 / 按键 / 光标 / 历史
call(ME, 'setDownTime(J)V', eventPeer, [500]);
assert.equal(call(ME, 'getDownTime()J', eventPeer), 500n);
assert.equal(call(ME, 'getEventTimeNano()J', eventPeer), 200000000n);
call(ME, 'setButtonState(I)V', eventPeer, [1]);
assert.equal(call(ME, 'getButtonState()I', eventPeer), 1);
call(ME, 'setActionButton(I)V', eventPeer, [2]);
assert.equal(call(ME, 'getActionButton()I', eventPeer), 2);
assert.equal(call(ME, 'getXCursorPosition()F', eventPeer), 20);
assert.equal(call(ME, 'getYCursorPosition()F', eventPeer), 40);
eventPeer.history.push({ eventTime: 150 });
assert.equal(call(ME, 'getHistoricalEventTimeNano(I)J', eventPeer, [0]), 150000000n);

// Matrix 变换
const rotateMatrix = stat(ME, 'createRotateMatrix(III)Landroid/graphics/Matrix;', [90, 0, 0]);
const unitEvent = makeEvent(0, 0, 0, 10, 0);
call(ME, 'applyTransform(Landroid/graphics/Matrix;)V', unitEvent.$peer, [rotateMatrix]);
assert.ok(Math.abs(unitEvent.$peer.x) < 1e-9);
assert.ok(Math.abs(unitEvent.$peer.y - 10) < 1e-9);
assert.ok(Math.abs(unitEvent.$peer.rawY - 10) < 1e-9);

// addBatch 合并指针
const baseEvent = makeEvent(0, 0, 0, 1, 1);
const extraEvent = makeEvent(0, 0, 0, 2, 2);
extraEvent.$peer.pointerIds = [5];
extraEvent.$peer.pointerXs = [7];
extraEvent.$peer.pointerYs = [8];
extraEvent.$peer.pointerCount = 1;
assert.equal(call(ME, 'addBatch(Landroid/view/MotionEvent;)Z', baseEvent.$peer, [extraEvent]), true);
assert.equal(call(ME, 'getPointerCount()I', baseEvent.$peer), 2);
assert.equal(baseEvent.$peer.pointerIds[1], 5);

// 边界判断与无历史裁剪
const insideEvent = makeEvent(0, 0, 0, 50, 50);
assert.equal(call(ME, 'isWithinBoundsNoHistory(FFFF)Z', insideEvent.$peer, [0, 0, 100, 100]), true);
const outsideEvent = makeEvent(0, 0, 0, 150, 150);
assert.equal(call(ME, 'isWithinBoundsNoHistory(FFFF)Z', outsideEvent.$peer, [0, 0, 100, 100]), false);
const clampedEvent = call(ME, 'clampNoHistory(FFFF)Landroid/view/MotionEvent;', outsideEvent.$peer, [0, 0, 100, 100]);
assert.equal(clampedEvent.$peer.x, 100);
assert.equal(clampedEvent.$peer.y, 100);
assert.ok(call(ME, 'clampNoHistory(FFFF)Landroid/view/MotionEvent;', insideEvent.$peer, [0, 0, 100, 100])
  === insideEvent);

// pointer id 位图与 split / cancel
const multiEvent = makeEvent(0, 0, 0, 1, 1);
multiEvent.$peer.pointerIds = [2, 7];
multiEvent.$peer.pointerXs = [3, 4];
multiEvent.$peer.pointerYs = [5, 6];
multiEvent.$peer.pointerCount = 2;
assert.equal(call(ME, 'getPointerIdBits()I', multiEvent.$peer), (1 << 2) | (1 << 7));
const splitEvent = call(ME, 'split(I)Landroid/view/MotionEvent;', multiEvent.$peer, [1 << 7]);
assert.equal(splitEvent.$peer.pointerIds.length, 1);
assert.equal(splitEvent.$peer.pointerIds[0], 7);
assert.equal(splitEvent.$peer.x, 4);
assert.equal(call(ME, 'split(I)Landroid/view/MotionEvent;', multiEvent.$peer, [1 << 3]), null);
call(ME, 'cancel()V', multiEvent.$peer);
assert.equal(call(ME, 'getAction()I', multiEvent.$peer), 3);

// 静态字符串
assert.equal(stat(ME, 'buttonStateToString(I)Ljava/lang/String;', [1]), 'BUTTON_PRIMARY');
assert.equal(stat(ME, 'buttonStateToString(I)Ljava/lang/String;', [0]), '0x0');
assert.equal(stat(ME, 'classificationToString(I)Ljava/lang/String;', [2]), 'BUTTON');
assert.equal(stat(ME, 'classificationToString(I)Ljava/lang/String;', [9]), 'UNKNOWN');
assert.equal(stat(ME, 'toolTypeToString(I)Ljava/lang/String;', [2]), 'STYLUS');
assert.equal(stat(ME, 'toolTypeToString(I)Ljava/lang/String;', [99]), 'UNKNOWN');

// Parcel 往返
const motionParcel = vm.allocateRawObject('Landroid/os/Parcel;');
motionParcel.$peer = { vm };
call(ME, 'writeToParcel(Landroid/os/Parcel;I)V', eventPeer, [motionParcel]);
const restoredEvent = stat(ME, 'createFromParcelBody(Landroid/os/Parcel;)Landroid/view/MotionEvent;', [motionParcel]);
assert.equal(restoredEvent.$peer.x, 20);
assert.equal(restoredEvent.$peer.downTime, 500);

// 两个隐藏 obtain 重载
const coords = vm.newArray('[Landroid/view/MotionEvent$PointerCoords;', 2, [
  { $peer: { x: 10, y: 20, pressure: 0.5, size: 0.25 } },
  { $peer: { x: 30, y: 40 } },
]);
const properties = vm.newArray('[Landroid/view/MotionEvent$PointerProperties;', 2, [
  { $peer: { id: 3, toolType: 2 } },
  { $peer: { id: 4 } },
]);
const multiObtained = stat(ME,
  'obtain(JJII[Landroid/view/MotionEvent$PointerProperties;[Landroid/view/MotionEvent$PointerCoords;IIFFIIIII)Landroid/view/MotionEvent;',
  [0, 0, 0, 2, properties, coords, 0, 0, 1, 1, 0, 0, 0x1000, 0, 0]);
assert.equal(multiObtained.$peer.pointerCount, 2);
assert.equal(multiObtained.$peer.pointerIds[0], 3);
assert.equal(multiObtained.$peer.x, 10);
assert.equal(multiObtained.$peer.source, 0x1000);
const flatObtained = stat(ME, 'obtain(JJIFFFFIFFIIII)Landroid/view/MotionEvent;',
  [0, 0, 0, 5, 6, 0.5, 0.25, 0, 1, 1, 0, 0, 0x1000, 0]);
assert.equal(flatObtained.$peer.x, 5);
assert.equal(flatObtained.$peer.pressure, 0.5);
assert.equal(flatObtained.$peer.flags, 0);
}

/* 36. Window：销毁 / 回调分派 / 标志位 / 关闭策略 */
{
const WIN = 'Landroid/view/Window;';
const windowPeer = { vm };
windowPeer.window = { decorView: {}, contentView: { id: 1 } };
windowPeer.dialog = { contentView: { id: 2 } };
windowPeer.screen = { width: 100, height: 100 };

assert.equal(call(WIN, 'isDestroyed()Z', windowPeer), false);
assert.equal(call(WIN, 'decorFitsSystemWindows()Z', windowPeer), true);
call(WIN, 'setDecorFitsSystemWindows(Z)V', windowPeer, [false]);
assert.equal(call(WIN, 'decorFitsSystemWindows()Z', windowPeer), false);

// 销毁与内容清理
call(WIN, 'clearContentView()V', windowPeer);
assert.equal(windowPeer.window.contentView, null);
assert.equal(windowPeer.dialog.contentView, null);
call(WIN, 'destroy()V', windowPeer);
assert.equal(call(WIN, 'isDestroyed()Z', windowPeer), true);

// 关闭 / 滑动关闭回调
let dismissedArgs = null;
call(WIN, 'setOnWindowDismissedCallback(Landroid/view/Window$OnWindowDismissedCallback;)V', windowPeer,
  [{ onWindowDismissed: (finishTask, suppress) => { dismissedArgs = [finishTask, suppress]; } }]);
call(WIN, 'dispatchOnWindowDismissed(ZZ)V', windowPeer, [true, false]);
assert.deepEqual(dismissedArgs, [true, false]);
assert.equal(windowPeer.$lastWindowDismissed.finishTask, true);
let swipeDismissed = false;
call(WIN, 'setOnWindowSwipeDismissedCallback(Landroid/view/Window$OnWindowSwipeDismissedCallback;)V', windowPeer,
  [{ onWindowSwipeDismissed: () => { swipeDismissed = true; } }]);
call(WIN, 'dispatchOnWindowSwipeDismissed()V', windowPeer);
assert.equal(swipeDismissed, true);
assert.equal(windowPeer.$swipeDismissed, true);

// WindowControllerCallback
const controllerCallback = { $peer: {} };
call(WIN, 'setWindowControllerCallback(Landroid/view/Window$WindowControllerCallback;)V', windowPeer,
  [controllerCallback]);
assert.ok(call(WIN, 'getWindowControllerCallback()Landroid/view/Window$WindowControllerCallback;', windowPeer)
  === controllerCallback);

// 标志位与属性分派
call(WIN, 'addPrivateFlags(I)V', windowPeer, [0x4]);
call(WIN, 'addPrivateFlags(I)V', windowPeer, [0x8]);
assert.equal(windowPeer.privateFlags, 0x0c);
call(WIN, 'addSystemFlags(I)V', windowPeer, [0x10]);
assert.equal(windowPeer.systemFlags, 0x10);
let attributeDispatch = null;
windowPeer.callback = {
  onWindowAttributesChanged: (params) => { attributeDispatch = params; },
};
const layoutParams = { $peer: { width: 200 } };
call(WIN, 'dispatchWindowAttributesChanged(Landroid/view/WindowManager$LayoutParams;)V', windowPeer, [layoutParams]);
assert.ok(attributeDispatch === layoutParams);
assert.ok(windowPeer.attributes === layoutParams);

// 触摸外部关闭
call(WIN, 'setCloseOnTouchOutside(Z)V', windowPeer, [true]);
const outsideDown = { $peer: { action: 0, x: 150, y: 150 } };
const outsideUp = { $peer: { action: 1, x: 150, y: 150 } };
assert.equal(call(WIN, 'shouldCloseOnTouch(Landroid/content/Context;Landroid/view/MotionEvent;)Z', windowPeer,
  [null, outsideDown]), false);
assert.equal(windowPeer.$closeOnTouchOutsideArmed, true);
assert.equal(call(WIN, 'shouldCloseOnTouch(Landroid/content/Context;Landroid/view/MotionEvent;)Z', windowPeer,
  [null, outsideUp]), true);
assert.equal(windowPeer.$closeOnTouchOutsideFired, 1);
const untouchedPeer = { vm };
call(WIN, 'setCloseOnTouchOutsideIfNotSet(Z)V', untouchedPeer, [true]);
call(WIN, 'setCloseOnTouchOutsideIfNotSet(Z)V', untouchedPeer, [false]);
assert.equal(untouchedPeer.$closeOnTouchOutside, true);
call(WIN, 'alwaysReadCloseOnTouchAttr()V', untouchedPeer);
assert.equal(untouchedPeer.$alwaysReadCloseOnTouchAttr, true);

// Feature / 高度 / 背景视图 / dim / 图标
windowPeer.features = 0x41;
windowPeer.localFeatures = 0x41;
call(WIN, 'removeFeature(I)V', windowPeer, [0x01]);
assert.equal(windowPeer.features, 0x40);
assert.equal(windowPeer.localFeatures, 0x40);
windowPeer.elevation = 12;
assert.equal(call(WIN, 'getElevation()F', windowPeer), 12);
const statusBarView = { id: 'status' };
const navigationBarView = { id: 'navigation' };
windowPeer.$statusBarBackgroundView = statusBarView;
windowPeer.$navigationBarBackgroundView = navigationBarView;
assert.ok(call(WIN, 'getStatusBarBackgroundView()Landroid/view/View;', windowPeer).$view === statusBarView);
assert.ok(call(WIN, 'getNavigationBarBackgroundView()Landroid/view/View;', windowPeer).$view === navigationBarView);
assert.equal(call(WIN, 'haveDimAmount()Z', windowPeer), false);
call(WIN, 'setDimAmount(F)V', windowPeer, [0.5]);
assert.equal(call(WIN, 'haveDimAmount()Z', windowPeer), true);
call(WIN, 'setDefaultIcon(I)V', windowPeer, [0x7f020001]);
call(WIN, 'setDefaultLogo(I)V', windowPeer, [0x7f020002]);
assert.equal(windowPeer.defaultIcon, 0x7f020001);
assert.equal(windowPeer.defaultLogo, 0x7f020002);

// 滚动捕获 / 主题 / 覆盖层
const scrollListener = { $peer: {} };
call(WIN, 'requestScrollCapture(Landroid/view/IScrollCaptureResponseListener;)V', windowPeer, [scrollListener]);
assert.ok(windowPeer.$scrollCaptureListener === scrollListener);
assert.equal(windowPeer.$scrollCaptureRequested, 1);
call(WIN, 'setTheme(I)V', windowPeer, [0x7f0e0001]);
assert.equal(windowPeer.theme, 0x7f0e0001);
call(WIN, 'setOverlayWithDecorCaptionEnabled(Z)V', windowPeer, [true]);
assert.equal(call(WIN, 'isOverlayWithDecorCaptionEnabled()Z', windowPeer), true);

// 受限标题区回调
let captionRect = null;
call(WIN, 'setRestrictedCaptionAreaListener(Landroid/view/Window$OnRestrictedCaptionAreaChangedListener;)V',
  windowPeer, [{ onRestrictedCaptionAreaChanged: (rect) => { captionRect = rect; } }]);
call(WIN, 'notifyRestrictedCaptionAreaCallback(IIII)V', windowPeer, [10, 20, 30, 40]);
assert.equal(captionRect.$peer.left, 10);
assert.equal(captionRect.$peer.bottom, 40);
assert.equal(windowPeer.$restrictedCaptionArea.right, 30);

// 多窗口 / PIP / relaunched
const modeEvents = [];
windowPeer.callback = {
  onMultiWindowModeChanged: (value) => modeEvents.push(['multi', value]),
  onPictureInPictureModeChanged: (value) => modeEvents.push(['pip', value]),
};
call(WIN, 'onMultiWindowModeChanged()V', windowPeer);
assert.equal(windowPeer.$multiWindowMode, true);
call(WIN, 'onPictureInPictureModeChanged(Z)V', windowPeer, [true]);
assert.equal(windowPeer.$pictureInPictureMode, true);
assert.deepEqual(modeEvents, [['multi', true], ['pip', true]]);
call(WIN, 'reportActivityRelaunched()V', windowPeer);
call(WIN, 'reportActivityRelaunched()V', windowPeer);
assert.equal(windowPeer.$activityRelaunched, 2);
}

/* 37. TextView：布局构建 / 文本编辑 / 文本服务 / 链接操作 */
{
const TV = 'Landroid/widget/TextView;';
let tvText = 'hello world';
const tvView = {
  getText: () => tvText,
  setText: (value) => { tvText = String(value); },
  getWidth: () => 100,
  getHeight: () => 50,
  requestLayout: () => { tvView.layoutRequests = (tvView.layoutRequests | 0) + 1; },
};
const tv = { vm, view: tvView };

// Drawable 偏移 / 返回键结束时文本选择模式
tvView.compoundDrawables = [{ intrinsicWidth: 5 }, null, { intrinsicWidth: 3 }];
assert.equal(call(TV, 'getHorizontalOffsetForDrawables()I', tv), 8);
tvView.compoundDrawables = null;
assert.equal(call(TV, 'handleBackInTextActionModeIfNeeded(Landroid/view/KeyEvent;)Z', tv,
  [{ $peer: { keyCode: 4, action: 1 } }]), false);
tv.$textActionMode = { $peer: {} };
assert.equal(call(TV, 'handleBackInTextActionModeIfNeeded(Landroid/view/KeyEvent;)Z', tv,
  [{ $peer: { keyCode: 4, action: 1 } }]), true);
assert.equal(tv.$textActionMode, null);

// 错误状态
tv.$errorText = 'bad';
tv.$errorChanged = true;
call(TV, 'hideErrorIfUnchanged()V', tv);
assert.equal(tv.$errorText, 'bad');
call(TV, 'resetErrorChangedFlag()V', tv);
assert.equal(tv.$errorChanged, false);
call(TV, 'hideErrorIfUnchanged()V', tv);
assert.equal(tv.$errorText, null);

// 提取模式 / 拼写检查 / 布局清理与构建
const extractionRequest = { $peer: {} };
call(TV, 'setExtracting(Landroid/view/inputmethod/ExtractedTextRequest;)V', tv, [extractionRequest]);
assert.equal(call(TV, 'isInExtractedMode()Z', tv), true);
tv.$layout = { $peer: {} };
tvView.layout = { width: 1 };
call(TV, 'nullLayouts()V', tv);
assert.equal(tv.$layout, null);
assert.equal(tvView.layout, null);
assert.equal(tvView.layoutRequests, 1);
call(TV, 'onPerformSpellCheck()V', tv);
call(TV, 'onPerformSpellCheck()V', tv);
assert.equal(tv.$spellCheckPerformed, 2);

call(TV, 'makeNewLayout(IILandroid/text/BoringLayout$Metrics;Landroid/text/BoringLayout$Metrics;IZ)V',
  tv, [120, 100, { $peer: { width: 100 } }, null, 4, true]);
assert.equal(tv.$layout.$peer.width, 120);
assert.equal(tv.$layout.$peer.bringIntoView, true);
assert.ok(tvView.layout === tv.$layout.$peer);
assert.equal(call(TV, 'useDynamicLayout()Z', tv), false);
tv.$dynamicLayout = true;
assert.equal(call(TV, 'useDynamicLayout()Z', tv), true);
const singleLayout = call(TV,
  'makeSingleLayout(ILandroid/text/BoringLayout$Metrics;ILandroid/text/Layout$Alignment;ZLandroid/text/TextUtils$TruncateAt;Z)Landroid/text/Layout;',
  tv, [200, null, 8, { $peer: { name: 'ALIGN_NORMAL' } }, true, { $peer: { name: 'END' } }, true]);
assert.equal(singleLayout.$peer.singleLine, true);
assert.equal(singleLayout.$peer.width, 200);

// IME / 光标 / ContentCapture
call(TV, 'setImeConsumesInput(Z)V', tv, [true]);
assert.equal(tv.$imeConsumesInput, true);
assert.equal(call(TV, 'isCursorVisibleFromAttr()Z', tv), true);
tvView.cursorVisible = false;
assert.equal(call(TV, 'isCursorVisibleFromAttr()Z', tv), false);
call(TV, 'notifyContentCaptureTextChanged()V', tv);
call(TV, 'notifyContentCaptureTextChanged()V', tv);
assert.equal(tv.$contentCaptureTextChanges, 2);

// 静态颜色接口走 TypedArray
const typedArray = { $peer: { getColor: (index, def) => (index === 0 ? 0xff00ff00 : def) } };
assert.equal(stat(TV, 'getTextColor(Landroid/content/Context;Landroid/content/res/TypedArray;I)I',
  [null, typedArray, 0xff000000]), 0xff00ff00);
const textColors = stat(TV, 'getTextColors(Landroid/content/Context;Landroid/content/res/TypedArray;)Landroid/content/res/ColorStateList;',
  [null, typedArray]);
assert.deepEqual(textColors.$peer.colors, [0xff00ff00]);

// Locale / WordIterator / CharacterBounds
const textLocale = call(TV, 'getTextServicesLocale()Ljava/util/Locale;', tv);
assert.equal(textLocale.$peer.language, 'zh');
assert.equal(call(TV, 'supportsAutoSizeText()Z', tv), true);
assert.equal(call(TV, 'getSpellCheckerLocale()Ljava/util/Locale;', tv).$peer.country, 'CN');
const wordIterator = call(TV, 'getWordIterator()Landroid/text/method/WordIterator;', tv);
assert.ok(wordIterator === call(TV, 'getWordIterator()Landroid/text/method/WordIterator;', tv));
assert.equal(wordIterator.$peer.locale.$peer.language, 'zh');
const cursorAnchorBuilder = { $peer: {} };
call(TV, 'populateCharacterBounds(Landroid/view/inputmethod/CursorAnchorInfo$Builder;IIFF)V',
  tv, [cursorAnchorBuilder, 1, 3, 10, 20]);
assert.equal(cursorAnchorBuilder.$peer.characterBounds.start, 1);
assert.equal(cursorAnchorBuilder.$peer.characterBounds.bottom, 20);
assert.equal(call(TV, 'isPositionVisible(FF)Z', tv, [50, 20]), true);
assert.equal(call(TV, 'isPositionVisible(FF)Z', tv, [150, 20]), false);

// 文本链接 / ActionMode
const textLinkSpan = { $peer: {} };
assert.equal(call(TV, 'requestActionMode(Landroid/view/textclassifier/TextLinks$TextLinkSpan;)Z', tv, [textLinkSpan]), true);
assert.ok(tv.$textActionMode === textLinkSpan);
assert.equal(call(TV, 'handleClick(Landroid/view/textclassifier/TextLinks$TextLinkSpan;)Z', tv, [textLinkSpan]), true);
assert.equal(tv.$textLinkClicks, 1);
call(TV, 'stopTextActionMode()V', tv);
assert.equal(tv.$textActionMode, null);
assert.equal(tv.$actionModeStopped, 1);
call(TV, 'hideFloatingToolbar(I)V', tv, [3]);
assert.equal(tv.$floatingToolbarHidden, 3);
call(TV, 'viewClicked(Landroid/view/inputmethod/InputMethodManager;)V', tv, [null]);
assert.equal(tv.$viewClicked, 1);
call(TV, 'setTextOperationUser(Landroid/os/UserHandle;)V', tv, [{ $peer: { id: 10 } }]);
assert.ok(tv.$textOperationUser);

// 真实文本编辑
call(TV, 'deleteText_internal(II)V', tv, [0, 5]);
assert.equal(tvText, ' world');
assert.equal(tv.$selectionStart, 0);
call(TV, 'replaceText_internal(IILjava/lang/CharSequence;)V', tv, [0, 0, 'Hi']);
assert.equal(tvText, 'Hi world');
assert.equal(tv.$selectionEnd, 2);
call(TV, 'setSpan_internal(Ljava/lang/Object;III)V', tv, [{ $peer: {} }, 0, 2, 33]);
assert.equal(tv.$spans.length, 1);
assert.equal(tv.$spans[0].end, 2);
call(TV, 'setCursorPosition_internal(II)V', tv, [3, 5]);
assert.equal(tv.$selectionStart, 3);
assert.equal(tv.$selectionEnd, 5);
}

/* 38. TelephonyManager：逐卡状态、网络制式、通话/数据/IMS 与静态工具 */
{
const TM = 'Landroid/telephony/TelephonyManager;';
const tm = vm.getSystemService('telephony').$peer;

// 默认单卡 GSM / LTE / SIM 就绪
assert.equal(call(TM, 'getMaxNumberOfSimultaneouslyActiveSims()I', tm), 1);
assert.equal(call(TM, 'isMultiSimEnabled()Z', tm), false);
assert.equal(call(TM, 'getCurrentPhoneType()I', tm), 1);
assert.equal(call(TM, 'getMultiSimConfiguration()Landroid/telephony/TelephonyManager$MultiSimVariants;', tm).$peer.name, 'SINGLE');
assert.equal(call(TM, 'getNetworkType(I)I', tm, [0]), 13);
assert.equal(call(TM, 'getNetworkTypeName()Ljava/lang/String;', tm), 'LTE');
assert.equal(call(TM, 'getSimCardState()I', tm), 5);
assert.equal(call(TM, 'hasIccCard(I)Z', tm, [0]), true);
assert.equal(call(TM, 'getNetworkCountryIsoForPhone(I)Ljava/lang/String;', tm, [0]).length, 2);

// 逐卡 SIM / 运营商 / 网络写入
call(TM, 'setSimOperatorNumericForPhone(ILjava/lang/String;)V', tm, [1, '46000']);
assert.equal(call(TM, 'getSimOperatorNumericForPhone(I)Ljava/lang/String;', tm, [1]), '46000');
assert.equal(call(TM, 'getSimOperatorNumeric()Ljava/lang/String;', tm), '00101');
call(TM, 'setSimOperatorNameForPhone(ILjava/lang/String;)V', tm, [1, 'CMCC']);
assert.equal(call(TM, 'getSimOperatorNameForPhone(I)Ljava/lang/String;', tm, [1]), 'CMCC');
call(TM, 'setSimCountryIsoForPhone(ILjava/lang/String;)V', tm, [1, 'cn']);
assert.equal(stat(TM, 'getSimCountryIsoForPhone(I)Ljava/lang/String;', [1]), 'cn');
call(TM, 'setSimStateForPhone(ILjava/lang/String;)V', tm, [1, 'ABSENT']);
assert.equal(call(TM, 'getSimCardState(I)I', tm, [1]), 1);
assert.equal(call(TM, 'hasIccCard(I)Z', tm, [1]), false);
call(TM, 'setSimStateForPhone(ILjava/lang/String;)V', tm, [1, 'READY']);
assert.equal(call(TM, 'hasIccCard(I)Z', tm, [1]), true);

call(TM, 'setNetworkOperatorNameForPhone(ILjava/lang/String;)V', tm, [0, 'Carrier']);
assert.equal(call(TM, 'getNetworkOperatorName(I)Ljava/lang/String;', tm, [0]), 'Carrier');
call(TM, 'setNetworkOperatorNumericForPhone(ILjava/lang/String;)V', tm, [0, '46001']);
assert.equal(call(TM, 'getNetworkOperatorForPhone(I)Ljava/lang/String;', tm, [0]), '46001');
call(TM, 'setNetworkRoamingForPhone(IZ)V', tm, [0, true]);
assert.equal(call(TM, 'isNetworkRoaming(I)Z', tm, [0]), true);
call(TM, 'setDataNetworkTypeForPhone(II)V', tm, [0, 20]);
assert.equal(call(TM, 'getDataNetworkType(I)I', tm, [0]), 20);
assert.equal(call(TM, 'getNetworkTypeName()Ljava/lang/String;', tm), 'NR');
call(TM, 'setPhoneType(I)V', tm, [2]);
assert.equal(call(TM, 'getCurrentPhoneType()I', tm), 2);

call(TM, 'setBasebandVersion(Ljava/lang/String;)V', tm, ['v1']);
assert.equal(call(TM, 'getBasebandVersion()Ljava/lang/String;', tm), 'v1');
call(TM, 'setLine1NumberForDisplay(ILjava/lang/String;Ljava/lang/String;)Z', tm, [0, '+8613800000000', 'Me']);
assert.equal(call(TM, 'getLine1Number(I)Ljava/lang/String;', tm, [0]), '+8613800000000');
assert.equal(call(TM, 'getLine1AlphaTag()Ljava/lang/String;', tm), 'Me');
call(TM, 'setVoiceMailNumber(ILjava/lang/String;Ljava/lang/String;)Z', tm, [0, '13800100000', 'VM']);
assert.equal(call(TM, 'getVoiceMailNumber(I)Ljava/lang/String;', tm, [0]), '13800100000');
assert.equal(call(TM, 'getVoiceMailAlphaTag(I)Ljava/lang/String;', tm, [0]), 'VM');

// 通话状态
call(TM, 'dial(Ljava/lang/String;)V', tm, ['10086']);
assert.equal(tm.$tm.dialedNumber, '10086');
assert.equal(call(TM, 'isOffhook()Z', tm), true);
assert.equal(call(TM, 'getCallState(I)I', tm, [0]), 2);
assert.equal(call(TM, 'endCall()Z', tm), true);
assert.equal(call(TM, 'isIdle()Z', tm), true);

// 射频与数据连接
call(TM, 'setRadio(Z)Z', tm, [false]);
assert.equal(call(TM, 'isRadioOn()Z', tm), false);
call(TM, 'toggleRadioOnOff()V', tm);
assert.equal(call(TM, 'isRadioOn()Z', tm), true);
call(TM, 'shutdownAllRadios()V', tm);
assert.equal(call(TM, 'isAnyRadioPoweredOn()Z', tm), false);
call(TM, 'setRadioEnabled(Z)V', tm, [true]);
assert.equal(call(TM, 'getRadioPowerState()I', tm), 1);
call(TM, 'setDataEnabled(IZ)V', tm, [0, false]);
assert.equal(call(TM, 'getDataEnabled()Z', tm), false);
assert.equal(call(TM, 'isDataConnectivityPossible()Z', tm), false);
call(TM, 'enableDataConnectivity()Z', tm);
assert.equal(call(TM, 'getDataEnabled(I)Z', tm, [0]), true);
call(TM, 'setDataRoamingEnabled(Z)V', tm, [true]);
assert.equal(tm.$tm.dataRoamingEnabled, true);

// IMS / 视频通话
call(TM, 'enableIms(I)V', tm, [0]);
assert.equal(call(TM, 'isImsRegistered()Z', tm), true);
assert.equal(call(TM, 'isVolteAvailable()Z', tm), true);
call(TM, 'resetIms(I)V', tm, [0]);
assert.equal(call(TM, 'isImsRegistered(I)Z', tm, [0]), false);
call(TM, 'enableVideoCalling(Z)V', tm, [true]);
assert.equal(call(TM, 'isVideoTelephonyAvailable()Z', tm), true);

// 网络制式策略
call(TM, 'setPreferredNetworkType(II)Z', tm, [0, 20]);
assert.equal(call(TM, 'getPreferredNetworkType(I)I', tm, [0]), 20);
call(TM, 'setAllowedNetworkTypes(J)Z', tm, [0b1000n]);
assert.equal(call(TM, 'getAllowedNetworkTypes()J', tm), 8n);
call(TM, 'setAllowedNetworkTypesForReason(IJ)V', tm, [1, 0b100n]);
assert.equal(call(TM, 'getAllowedNetworkTypesForReason(I)J', tm, [1]), 4n);

// ICC 锁
assert.equal(call(TM, 'isIccLockEnabled()Z', tm), false);
assert.equal(call(TM, 'setIccLockEnabled(ZLjava/lang/String;)Landroid/telephony/PinResult;', tm, [true, '1234']).$peer.result, 0);
assert.equal(call(TM, 'isIccLockEnabled()Z', tm), true);
assert.equal(call(TM, 'changeIccLockPin(Ljava/lang/String;Ljava/lang/String;)Landroid/telephony/PinResult;',
  tm, ['0000', '5678']).$peer.result, 1);
assert.equal(call(TM, 'changeIccLockPin(Ljava/lang/String;Ljava/lang/String;)Landroid/telephony/PinResult;',
  tm, ['1234', '5678']).$peer.result, 0);

// 语音信箱 / 槽位映射
const vvm = { $peer: { id: 7 } };
call(TM, 'setVisualVoicemailEnabled(Landroid/telecom/PhoneAccountHandle;Z)V', tm, [vvm, true]);
assert.equal(call(TM, 'isVisualVoicemailEnabled(Landroid/telecom/PhoneAccountHandle;)Z', tm, [vvm]), true);
assert.ok(call(TM, 'getVisualVoicemailSettings()Landroid/os/Bundle;', tm).$peer.map instanceof Map);
call(TM, 'switchSlots([I)Z', tm, [intArray([0])]);
assert.deepEqual(tm.$tm.switchedSlots, [0]);
assert.ok(call(TM, 'getLogicalToPhysicalSlotMapping()Ljava/util/Map;', tm).$peer.map instanceof Map);

// 回调：CellInfo 与 Consumer
let cellInfoDelivered = -1;
const cellCb = { onCellInfo(list) { cellInfoDelivered = list?.$peer?.items?.length ?? -1; } };
call(TM, 'requestCellInfoUpdate(Landroid/os/WorkSource;Ljava/util/concurrent/Executor;Landroid/telephony/TelephonyManager$CellInfoCallback;)V',
  tm, [null, null, cellCb]);
assert.equal(cellInfoDelivered, 0);
const consumed = [];
call(TM, 'setCallWaitingEnabled(ZLjava/util/concurrent/Executor;Ljava/util/function/Consumer;)V',
  tm, [true, null, { accept(value) { consumed.push(value); } }]);
assert.deepEqual(consumed, [0]);

// 静态工具
assert.equal(stat(TM, 'getMaxNumberVerificationTimeoutMillis()J'), 60000n);
assert.equal(stat(TM, 'getNetworkTypeName(I)Ljava/lang/String;', [13]), 'LTE');
assert.equal(stat(TM, 'getPhoneType(I)I', [4]), 2);
assert.equal(stat(TM, 'getBitMaskForNetworkType(I)J', [13]), 8192n);
assert.equal(stat(TM, 'isNetworkTypeValid(I)Z', [20]), true);
assert.equal(stat(TM, 'isNetworkTypeValid(I)Z', [21]), false);
assert.equal(stat(TM, 'getAllNetworkTypes()[I').$data.length, 20);
assert.equal(stat(TM, 'convertNetworkTypeBitmaskToString(J)Ljava/lang/String;', [0b1000n]), 'UMTS');
assert.equal(stat(TM, 'getAllNetworkTypesBitmask()J'), (1n << 21n) - 2n);
assert.equal(stat(TM, 'isValidAllowedNetworkTypesReason(I)Z', [1]), true);
assert.equal(stat(TM, 'isValidAllowedNetworkTypesReason(I)Z', [9]), false);
assert.equal(stat(TM, 'putIntAtIndex(Landroid/content/ContentResolver;Ljava/lang/String;II)Z',
  [null, 'k', 0, 42]), true);
assert.equal(stat(TM, 'getIntAtIndex(Landroid/content/ContentResolver;Ljava/lang/String;I)I',
  [null, 'k', 0]), 42);
assert.notEqual(stat(TM, 'getTelephonyProperty(Ljava/lang/String;Ljava/lang/String;)Ljava/lang/String;',
  ['ro.product.locale', 'fallback']), 'fallback');
assert.equal(stat(TM, 'getTelephonyProperty(Ljava/lang/String;Ljava/lang/String;)Ljava/lang/String;',
  ['no.such.prop', 'fallback']), 'fallback');
assert.ok(stat(TM, 'getDefault()Landroid/telephony/TelephonyManager;').$peer);
assert.equal(call(TM, 'getRadioHalVersion()Landroid/util/Pair;', tm).$peer.first, 1);
assert.equal(call(TM, 'getServiceStateForSubscriber(I)Landroid/telephony/ServiceState;', tm, [0]).$peer.voiceRegState, 0);

// 重置后回到默认值
call(TM, 'resetSettings()V', tm);
assert.equal(call(TM, 'getSimOperatorNumericForPhone(I)Ljava/lang/String;', tm, [1]), '00101');
assert.equal(call(TM, 'getCallState(I)I', tm, [0]), 0);
}

/* 39. NotificationManager：Zen 模式、监听器/助理授权、自动规则与通知通道 */
{
const NM = 'Landroid/app/NotificationManager;';
const nm = vm.getSystemService('notification').$peer;

assert.equal(call(NM, 'getZenMode()I', nm), 0);
assert.equal(call(NM, 'getCurrentInterruptionFilter()I', nm), 1);
assert.equal(call(NM, 'getEffectsSuppressor()Landroid/content/ComponentName;', nm), null);
assert.equal(call(NM, 'matchesCallFilter(Landroid/os/Bundle;)Z', nm, [null]), true);
assert.equal(call(NM, 'isNotificationPolicyAccessGrantedForPackage(Ljava/lang/String;)Z', nm, ['pkg']), true);

call(NM, 'setZenMode(ILandroid/net/Uri;Ljava/lang/String;)V', nm, [2, null, 'cond']);
assert.equal(call(NM, 'getZenMode()I', nm), 2);
assert.equal(call(NM, 'getCurrentInterruptionFilter()I', nm), 3);
assert.equal(call(NM, 'getZenModeConfig()Landroid/service/notification/ZenModeConfig;', nm).$peer.zenMode, 2);
assert.equal(stat(NM, 'zenModeToInterruptionFilter(I)I', [1]), 2);
assert.equal(stat(NM, 'zenModeFromInterruptionFilter(II)I', [0, 3]), 2);
assert.equal(stat(NM, 'zenModeFromInterruptionFilter(II)I', [1, 99]), 1);

assert.equal(call(NM, 'isSystemConditionProviderEnabled(Ljava/lang/String;)Z', nm, ['x']), false);
nm.$nm.conditionProviders.add('x');
assert.equal(call(NM, 'isSystemConditionProviderEnabled(Ljava/lang/String;)Z', nm, ['x']), true);

const suppressor = { $peer: { pkg: 'android', cls: 'Suppressor' } };
nm.$nm.effectsSuppressor = suppressor;
assert.ok(call(NM, 'getEffectsSuppressor()Landroid/content/ComponentName;', nm) === suppressor);

const assistant = { $peer: { pkg: 'assist', cls: 'Service' } };
call(NM, 'setNotificationAssistantAccessGranted(Landroid/content/ComponentName;Z)V', nm, [assistant, true]);
assert.equal(call(NM, 'isNotificationAssistantAccessGranted(Landroid/content/ComponentName;)Z', nm, [assistant]), true);
assert.ok(call(NM, 'getAllowedNotificationAssistant()Landroid/content/ComponentName;', nm) === assistant);
call(NM, 'allowAssistantAdjustment(Ljava/lang/String;)V', nm, ['volume']);
assert.deepEqual(call(NM, 'getAllowedAssistantAdjustments()Ljava/util/List;', nm).$peer.items, ['volume']);
call(NM, 'disallowAssistantAdjustment(Ljava/lang/String;)V', nm, ['volume']);
assert.deepEqual(call(NM, 'getAllowedAssistantAdjustments()Ljava/util/List;', nm).$peer.items, []);

call(NM, 'setNotificationPolicyAccessGranted(Ljava/lang/String;Z)V', nm, ['pkg', false]);
assert.equal(call(NM, 'isNotificationPolicyAccessGrantedForPackage(Ljava/lang/String;)Z', nm, ['pkg']), false);

const listener = { $peer: { pkg: 'listen', cls: 'Service' } };
call(NM, 'setNotificationListenerAccessGrantedForUser(Landroid/content/ComponentName;IZ)V', nm, [listener, 10, true]);
assert.equal(call(NM, 'getEnabledNotificationListeners(I)Ljava/util/List;', nm, [10]).$peer.items.length, 1);
assert.deepEqual(call(NM, 'getEnabledNotificationListenerPackages()Ljava/util/List;', nm).$peer.items, ['listen']);
assert.equal(call(NM, 'hasEnabledNotificationListener(Ljava/lang/String;Landroid/os/UserHandle;)Z',
  nm, ['listen', { $peer: { id: 10 } }]), true);
call(NM, 'setNotificationListenerAccessGrantedForUser(Landroid/content/ComponentName;IZ)V', nm, [listener, 10, false]);
assert.equal(call(NM, 'getEnabledNotificationListeners(I)Ljava/util/List;', nm, [10]).$peer.items.length, 0);

// 自动 Zen 规则
const ruleComponent = { $peer: { pkg: 'rulepkg', cls: 'RuleComp' } };
const rule = { $peer: { packageName: 'rulepkg', component: ruleComponent } };
const ruleId = call(NM, 'addAutomaticZenRule(Landroid/app/AutomaticZenRule;)Ljava/lang/String;', nm, [rule]);
assert.equal(ruleId, 'zen-1');
assert.ok(call(NM, 'getAutomaticZenRule(Ljava/lang/String;)Landroid/app/AutomaticZenRule;', nm, [ruleId]) === rule);
assert.equal(call(NM, 'getAutomaticZenRules()Ljava/util/Map;', nm).$peer.map.size, 1);
assert.equal(call(NM, 'getRuleInstanceCount(Landroid/content/ComponentName;)I', nm, [ruleComponent]), 1);
assert.equal(call(NM, 'updateAutomaticZenRule(Ljava/lang/String;Landroid/app/AutomaticZenRule;)Z', nm, [ruleId, rule]), true);
assert.equal(call(NM, 'setAutomaticZenRuleState(Ljava/lang/String;Landroid/service/notification/Condition;)V', nm, [ruleId, null]), undefined);
assert.equal(call(NM, 'removeAutomaticZenRule(Ljava/lang/String;)Z', nm, [ruleId]), true);
assert.equal(call(NM, 'getAutomaticZenRule(Ljava/lang/String;)Landroid/app/AutomaticZenRule;', nm, [ruleId]), null);
call(NM, 'addAutomaticZenRule(Landroid/app/AutomaticZenRule;)Ljava/lang/String;', nm, [rule]);
assert.equal(call(NM, 'removeAutomaticZenRules(Ljava/lang/String;)Z', nm, ['rulepkg']), true);
assert.equal(call(NM, 'getAutomaticZenRules()Ljava/util/Map;', nm).$peer.map.size, 0);

// 通道更新 / 静音 / 通知投递 / Toast 限流
const channel = { $peer: { id: 'chat' } };
call(NM, 'updateNotificationChannel(Ljava/lang/String;ILandroid/app/NotificationChannel;)V', nm, ['pkg', 1, channel]);
assert.ok(call(NM, 'getNotificationChannel(Ljava/lang/String;)Landroid/app/NotificationChannel;', nm, ['chat']) === channel);
assert.equal(nm.$nm.channelsUpdated, 1);
call(NM, 'silenceNotificationSound()V', nm);
assert.equal(nm.$nm.silencedCount, 1);
call(NM, 'notifyAsUser(Ljava/lang/String;ILandroid/app/Notification;Landroid/os/UserHandle;)V', nm, ['tag', 1, null, null]);
assert.equal(nm.$nm.notificationsAsUser, 1);
call(NM, 'cancelAsUser(Ljava/lang/String;ILandroid/os/UserHandle;)V', nm, ['tag', 1, null]);
call(NM, 'setToastRateLimitingEnabled(Z)V', nm, [true]);
assert.equal(nm.$nm.toastRateLimiting, true);

assert.ok(stat(NM, 'getService()Landroid/app/INotificationManager;')?.$peer);
assert.ok(stat(NM, 'from(Landroid/content/Context;)Landroid/app/NotificationManager;', [null])?.$peer);
}

/* 40. Vibrator：效果/节奏投递、能力查询、常驻效果与状态监听器 */
{
const VB = 'Landroid/os/Vibrator;';
const vibrator = vm.getSystemService('vibrator').$peer;

assert.equal(call(VB, 'hasVibrator()Z', vibrator), 1);
assert.equal(call(VB, 'hasAmplitudeControl()Z', vibrator), 1);
assert.equal(call(VB, 'getId()I', vibrator), 0);
assert.equal(call(VB, 'hasFrequencyControl()Z', vibrator), true);
assert.equal(call(VB, 'hasExternalControl()Z', vibrator), false);
assert.equal(call(VB, 'getResonantFrequency()F', vibrator), 150);
assert.equal(call(VB, 'getQFactor()F', vibrator), 8);
assert.equal(call(VB, 'getMaximumAmplitude(F)F', vibrator, [150]), 1);
assert.equal(call(VB, 'getHapticChannelMaximumAmplitude()F', vibrator), 1);
assert.equal(call(VB, 'getDefaultHapticFeedbackIntensity()I', vibrator), 2);
assert.equal(call(VB, 'getDefaultNotificationVibrationIntensity()I', vibrator), 2);
assert.equal(call(VB, 'getDefaultRingVibrationIntensity()I', vibrator), 2);
assert.deepEqual(call(VB, 'getInfo()Landroid/os/VibratorInfo;', vibrator).$peer.capabilities,
  ['ON_CALLBACK', 'AMPLITUDE_CONTROL', 'FREQUENCY_CONTROL']);
const freqRange = call(VB, 'getRelativeFrequencyRange()Landroid/util/Range;', vibrator);
assert.equal(freqRange.$peer.lower, 50);
assert.equal(freqRange.$peer.upper, 300);

call(VB, 'vibrate(J)V', vibrator, [1000]);
assert.equal(call(VB, 'isVibrating()Z', vibrator), true);
assert.deepEqual(vibrator.$vib.lastPattern, [1000]);
assert.equal(vibrator.$vib.vibrationCount, 1);

call(VB, 'vibrate([JI)V', vibrator, [vm.newArray('[J', 2, [100n, 50n]), -1]);
assert.equal(call(VB, 'isVibrating()Z', vibrator), true);
assert.equal(vibrator.$vib.lastPattern.length, 2);

const effect = { $peer: { duration: 200 } };
call(VB, 'vibrate(Landroid/os/VibrationEffect;)V', vibrator, [effect]);
assert.ok(vibrator.$vib.lastEffect === effect);
call(VB, 'vibrate(JLandroid/media/AudioAttributes;)V', vibrator, [50, null]);
assert.deepEqual(vibrator.$vib.lastPattern, [50]);
call(VB, 'vibrate([JILandroid/media/AudioAttributes;)V', vibrator, [vm.newArray('[J', 1, [30n]), -1, null]);
assert.equal(vibrator.$vib.lastPattern.length, 1);
call(VB, 'vibrate(Landroid/os/VibrationEffect;Landroid/media/AudioAttributes;)V', vibrator, [effect, null]);
call(VB, 'vibrate(ILjava/lang/String;Landroid/os/VibrationEffect;Ljava/lang/String;Landroid/media/AudioAttributes;)V',
  vibrator, [1, 'tag', effect, 'pkg', null]);
assert.ok(vibrator.$vib.lastEffect === effect);
call(VB, 'vibrate(ILjava/lang/String;Landroid/os/VibrationEffect;Ljava/lang/String;Landroid/os/VibrationAttributes;)V',
  vibrator, [1, 'tag', effect, 'pkg', null]);

call(VB, 'cancel()V', vibrator);
assert.equal(call(VB, 'isVibrating()Z', vibrator), false);
assert.equal(vibrator.$vib.cancelCount, 1);
call(VB, 'cancel(I)V', vibrator, [1]);
assert.equal(vibrator.$vib.cancelCount, 2);

assert.equal(call(VB, 'setAlwaysOnEffect(ILandroid/os/VibrationEffect;Landroid/media/AudioAttributes;)Z',
  vibrator, [1, effect, null]), true);
assert.ok(vibrator.$vib.alwaysOnEffects.get(1) === effect);
assert.equal(call(VB, 'setAlwaysOnEffect(ILjava/lang/String;ILandroid/os/VibrationEffect;Landroid/media/AudioAttributes;)Z',
  vibrator, [2, 'tag', 1, effect, null]), true);
assert.equal(vibrator.$vib.alwaysOnEffects.size, 2);

assert.deepEqual(call(VB, 'areEffectsSupported([I)[I', vibrator, [intArray([1, 2])]).$data, [2, 2]);
assert.equal(call(VB, 'areAllEffectsSupported([I)I', vibrator, [intArray([1, 2])]), 2);
assert.deepEqual(call(VB, 'arePrimitivesSupported([I)[Z', vibrator, [intArray([0, 1])]).$data, [true, true]);
assert.equal(call(VB, 'areAllPrimitivesSupported([I)Z', vibrator, [intArray([0, 1])]), true);
assert.equal(call(VB, 'getPrimitiveDurations([I)[I', vibrator, [intArray([0, 1, 2])]).$data.length, 3);

const states = [];
const listener = { onVibratorStateChanged(value) { states.push(value); } };
call(VB, 'addVibratorStateListener(Ljava/util/concurrent/Executor;Landroid/os/Vibrator$OnVibratorStateChangedListener;)V',
  vibrator, [null, listener]);
assert.deepEqual(states, [false]);
call(VB, 'vibrate(J)V', vibrator, [20]);
call(VB, 'addVibratorStateListener(Landroid/os/Vibrator$OnVibratorStateChangedListener;)V', vibrator, [listener]);
assert.deepEqual(states, [false, true]);
call(VB, 'removeVibratorStateListener(Landroid/os/Vibrator$OnVibratorStateChangedListener;)V', vibrator, [listener]);
assert.equal(vibrator.$vib.listeners.size, 0);
}

/* 41. android.system.Os：进程/用户/资源、fd、socket 选项与网络地址 */
{
const OS = 'Landroid/system/Os;';
const os = (key, args = []) => stat(OS, key, args);

assert.equal(os('getpgid(I)I', [1]), 1);
os('setpgid(II)V', [5, 9]);
assert.equal(os('getpgid(I)I', [5]), 9);
os('setreuid(II)V', [1000, 1001]);
os('setregid(II)V', [1000, 1001]);
assert.equal(os('getpwnam(Ljava/lang/String;)Landroid/system/StructPasswd;', ['shell']).$peer.uid, 2000);
assert.equal(os('getpwuid(I)Landroid/system/StructPasswd;', [0]).$peer.name, 'root');
assert.equal(os('getpwnam(Ljava/lang/String;)Landroid/system/StructPasswd;', ['nobody']), null);
assert.equal(os('getrlimit(I)Landroid/system/StructRlimit;', [7]).$peer.rlimCur, 1024n);
const waitStatus = { $peer: { value: 1 } };
assert.equal(os('waitpid(ILandroid/system/Int32Ref;I)I', [42, waitStatus, 0]), 42);
assert.equal(waitStatus.$peer.value, 0);

os('capset(Landroid/system/StructCapUserHeader;[Landroid/system/StructCapUserData;)V',
  [{ $peer: {} }, vm.newArray('[Landroid/system/StructCapUserData;', 1, [{ $peer: { effective: 1, permitted: 2, inheritable: 3 } }])]);
const caps = os('capget(Landroid/system/StructCapUserHeader;)[Landroid/system/StructCapUserData;', [{ $peer: {} }]);
assert.equal(caps.$data.length, 2);
assert.equal(caps.$data[0].$peer.effective, 1);
assert.equal(caps.$data[0].$peer.permitted, 2);

assert.equal(os('realpath(Ljava/lang/String;)Ljava/lang/String;', ['/data/../data/app/./x']), '/data/app/x');
VIRTUAL_FS.write('/tmp/os-unlink', new Uint8Array([1, 2, 3]));
assert.equal(VIRTUAL_FS.exists('/tmp/os-unlink'), true);
os('unlink(Ljava/lang/String;)V', ['/tmp/os-unlink']);
assert.equal(VIRTUAL_FS.exists('/tmp/os-unlink'), false);

const pipeFds = os('pipe2(I)[Ljava/io/FileDescriptor;', [0]);
assert.equal(pipeFds.$data.length, 2);
assert.equal(pipeFds.$data[0].$peer.kind, 'pipe');
assert.ok(pipeFds.$data[1].$peer.fd > pipeFds.$data[0].$peer.fd);

const inOffset = { $peer: { value: 5n } };
const outOffset = { $peer: { value: 10n } };
assert.equal(os('splice(Ljava/io/FileDescriptor;Landroid/system/Int64Ref;Ljava/io/FileDescriptor;Landroid/system/Int64Ref;JI)J',
  [pipeFds.$data[0], inOffset, pipeFds.$data[1], outOffset, 3n, 0]), 3n);
assert.equal(inOffset.$peer.value, 8n);
assert.equal(outOffset.$peer.value, 13n);

const socketFd = os('accept(Ljava/io/FileDescriptor;Ljava/net/SocketAddress;)Ljava/io/FileDescriptor;',
  [pipeFds.$data[0], { $peer: { host: '10.0.0.1', port: 8080 } }]);
assert.equal(socketFd.$peer.remoteHost, '10.0.0.1');
assert.equal(socketFd.$peer.remotePort, 8080);

const fd = pipeFds.$data[0];
os('setsockoptByte(Ljava/io/FileDescriptor;III)V', [fd, 1, 2, 200]);
assert.equal(os('getsockoptByte(Ljava/io/FileDescriptor;II)I', [fd, 1, 2]), 200);
assert.equal(os('getsockoptInt(Ljava/io/FileDescriptor;II)I', [fd, 1, 2]), 200);
os('setsockoptIpMreqn(Ljava/io/FileDescriptor;III)V', [fd, 1, 4, 12345]);
assert.equal(os('getsockoptInt(Ljava/io/FileDescriptor;II)I', [fd, 1, 4]), 12345);
os('setsockoptIfreq(Ljava/io/FileDescriptor;IILjava/lang/String;)V', [fd, 1, 3, 'wlan0']);
os('setsockoptGroupReq(Ljava/io/FileDescriptor;IILandroid/system/StructGroupReq;)V', [fd, 1, 6, { $peer: {} }]);
os('setsockoptLinger(Ljava/io/FileDescriptor;IILandroid/system/StructLinger;)V',
  [fd, 1, 5, { $peer: { onoff: 1, linger: 30 } }]);
const linger = os('getsockoptLinger(Ljava/io/FileDescriptor;II)Landroid/system/StructLinger;', [fd, 1, 5]);
assert.equal(linger.$peer.onoff, 1);
assert.equal(linger.$peer.linger, 30);
const ucred = os('getsockoptUcred(Ljava/io/FileDescriptor;II)Landroid/system/StructUcred;', [fd, 1, 7]);
assert.equal(ucred.$peer.uid, 1001);
assert.equal(ucred.$peer.gid, 1001);
assert.equal(os('getsockoptInAddr(Ljava/io/FileDescriptor;II)Ljava/net/InetAddress;', [fd, 1, 9]),
  null);

assert.equal(os('ioctlInt(Ljava/io/FileDescriptor;I)I', [fd, 1]), 0);
assert.equal(os('ioctlInetAddress(Ljava/io/FileDescriptor;ILjava/lang/String;)Ljava/net/InetAddress;',
  [fd, 1, 'wlan0']).$peer.host, '127.0.0.1');
assert.equal(os('fcntlVoid(Ljava/io/FileDescriptor;I)I', [fd, 3]), 0);

const ifaddrs = os('getifaddrs()[Landroid/system/StructIfaddrs;');
assert.equal(ifaddrs.$data.length, 1);
assert.equal(ifaddrs.$data[0].$peer.name, 'wlan0');
const v4 = os('android_getaddrinfo(Ljava/lang/String;Landroid/system/StructAddrinfo;I)[Ljava/net/InetAddress;',
  ['8.8.8.8', null, 0]);
assert.equal(v4.$data[0].$peer.host, '8.8.8.8');
const local = os('android_getaddrinfo(Ljava/lang/String;Landroid/system/StructAddrinfo;I)[Ljava/net/InetAddress;',
  ['localhost', null, 0]);
assert.equal(local.$data[0].$peer.host, '127.0.0.1');
assert.equal(os('getnameinfo(Ljava/net/InetAddress;I)Ljava/lang/String;', [v4.$data[0], 0]), '8.8.8.8');
}

/* 42. InputMethodManager：单例、软键盘、选择器、光标锚点与 IME 回调 */
{
const IMM = 'Landroid/view/inputmethod/InputMethodManager;';
const immObject = stat(IMM, 'getInstance()Landroid/view/inputmethod/InputMethodManager;');
const imm = immObject.$peer;
assert.ok(imm);
assert.ok(stat(IMM, 'peekInstance()Landroid/view/inputmethod/InputMethodManager;') === immObject);
assert.ok(stat(IMM, 'forContext(Landroid/content/Context;)Landroid/view/inputmethod/InputMethodManager;', [null]) === immObject);
stat(IMM, 'ensureDefaultInstanceForDefaultDisplayIfNecessary()V');

assert.equal(call(IMM, 'getInputMethodListAsUser(I)Ljava/util/List;', imm, [0]).$peer.items.length, 0);
assert.equal(call(IMM, 'getEnabledInputMethodListAsUser(I)Ljava/util/List;', imm, [0]).$peer.items.length, 0);
assert.ok(call(IMM, 'getDelegate()Landroid/view/inputmethod/InputMethodManager$DelegateImpl;', imm).$peer.manager === imm);
assert.ok(call(IMM, 'getDelegate()Landroid/view/inputmethod/InputMethodManager$DelegateImpl;', imm) ===
  call(IMM, 'getDelegate()Landroid/view/inputmethod/InputMethodManager$DelegateImpl;', imm));
assert.ok(call(IMM, 'getClient()Lcom/android/internal/view/IInputMethodClient;', imm).$peer);
assert.ok(call(IMM, 'getInputContext()Lcom/android/internal/view/IInputContext;', imm).$peer);

const token = { $peer: {} };
call(IMM, 'reportPerceptible(Landroid/os/IBinder;Z)V', imm, [token, true]);
assert.equal(imm.$imm.perceptibleReports.length, 1);
assert.equal(imm.$imm.perceptibleReports[0].perceptible, true);
assert.equal(call(IMM, 'hasActiveInputConnection(Landroid/view/View;)Z', imm, [{ view: {} }]), true);

const receiver = { sent: [], send(code) { this.sent.push(code); } };
call(IMM, 'showSoftInputUnchecked(ILandroid/os/ResultReceiver;)V', imm, [0, receiver]);
assert.equal(imm.$imm.softInputUncheckedShows, 1);
assert.deepEqual(receiver.sent, [1]);

call(IMM, 'windowDismissed(Landroid/os/IBinder;)V', imm, [token]);
assert.equal(imm.$imm.dismissedWindows.has(token), true);
call(IMM, 'checkFocus()V', imm);
assert.equal(imm.$imm.checkedFocus, 1);

const consumer = { $peer: {} };
call(IMM, 'registerImeConsumer(Landroid/view/ImeInsetsSourceConsumer;)V', imm, [consumer]);
assert.equal(imm.$imm.imeConsumers.size, 1);
call(IMM, 'unregisterImeConsumer(Landroid/view/ImeInsetsSourceConsumer;)V', imm, [consumer]);
assert.equal(imm.$imm.imeConsumers.size, 0);
assert.equal(typeof call(IMM, 'requestImeShow(Landroid/os/IBinder;)Z', imm, [token]), 'boolean');
call(IMM, 'notifyImeHidden(Landroid/os/IBinder;)V', imm, [token]);
call(IMM, 'removeImeSurface(Landroid/os/IBinder;)V', imm, [token]);
assert.equal(imm.$imm.removedSurfaces, 1);

assert.equal(call(IMM, 'isCursorAnchorInfoEnabled()Z', imm), false);
call(IMM, 'setUpdateCursorAnchorInfoMode(I)V', imm, [2]);
assert.equal(imm.$imm.cursorAnchorMode, 2);

let finished = null;
const seq = call(IMM, 'dispatchInputEvent(Landroid/view/InputEvent;Ljava/lang/Object;Landroid/view/inputmethod/InputMethodManager$FinishedInputEventCallback;Landroid/os/Handler;)I',
  imm, [null, null, { onFinishedInputEvent(value, handled) { finished = { value, handled }; } }, null]);
assert.equal(seq, 1);
assert.deepEqual(finished, { value: 1, handled: true });

call(IMM, 'showInputMethodPickerFromSystem(ZI)V', imm, [true, 2]);
assert.equal(call(IMM, 'isInputMethodPickerShown()Z', imm), true);
assert.equal(call(IMM, 'getDisplayId()I', imm), 2);
call(IMM, 'notifyUserAction()V', imm);
assert.equal(imm.$imm.userActions, 1);
assert.equal(call(IMM, 'getInputMethodWindowVisibleHeight()I', imm), 0);
call(IMM, 'dumpDebug(Landroid/util/proto/ProtoOutputStream;Landroid/util/proto/ProtoOutputStream;)V', imm);
assert.equal(imm.$imm.dumpCount, 1);

const span = { $peer: {} };
call(IMM, 'registerSuggestionSpansForNotification([Landroid/text/style/SuggestionSpan;)V',
  imm, [vm.newArray('[Landroid/text/style/SuggestionSpan;', 1, [span])]);
assert.equal(imm.$imm.suggestionSpans.size, 1);
call(IMM, 'notifySuggestionPicked(Landroid/text/style/SuggestionSpan;Ljava/lang/String;I)V',
  imm, [span, 'picked', 3]);
assert.equal(imm.$imm.suggestionPicks[0].text, 'picked');
assert.equal(imm.$imm.suggestionPicks[0].index, 3);
}

/* 43. Display：displayInfo 拷贝、层叠/颜色/亮度属性、访问控制与状态映射 */
{
const DISPLAY = 'Landroid/view/Display;';
const display = vm.displayObject().$peer;
call(DISPLAY, '<init>(Landroid/hardware/display/DisplayManagerGlobal;ILandroid/view/DisplayInfo;Landroid/view/DisplayAdjustments;)V',
  display, [null, 2, null, null]);
assert.equal(call(DISPLAY, 'getUniqueId()Ljava/lang/String;', display), 'local:2');

const info = {};
assert.equal(call(DISPLAY, 'getDisplayInfo(Landroid/view/DisplayInfo;)Z', display, [info]), true);
assert.equal(info.logicalWidth, vm.screen?.width || vm.resources?.width || 360);
assert.equal(call(DISPLAY, 'getDisplayInfo(Landroid/view/DisplayInfo;)Z', display, [null]), false);
assert.equal(call(DISPLAY, 'getLayerStack()I', display), 0);
assert.equal(call(DISPLAY, 'getType()I', display), 0);
assert.equal(call(DISPLAY, 'getAddress()Landroid/view/DisplayAddress;', display), null);
assert.equal(call(DISPLAY, 'getOwnerUid()I', display), 1000);
assert.equal(call(DISPLAY, 'getOwnerPackageName()Ljava/lang/String;', display), 'android');
assert.ok(call(DISPLAY, 'getDisplayAdjustments()Landroid/view/DisplayAdjustments;', display).$peer);

assert.equal(call(DISPLAY, 'getBrightnessDefault()F', display), 0.5);
const brightness = call(DISPLAY, 'getBrightnessInfo()Landroid/hardware/display/BrightnessInfo;', display);
assert.equal(brightness.$peer.brightness, 0.5);
assert.equal(brightness.$peer.brightnessMaximum, 1);
assert.equal(call(DISPLAY, 'getMaximumSizeDimension()I', display),
  Math.max(vm.screen?.width || 360, vm.screen?.height || 720));

call(DISPLAY, 'requestColorMode(I)V', display, [7]);
assert.equal(display.$display.requestedColorMode, 7);
assert.equal(call(DISPLAY, 'getColorMode()I', display), 0);
assert.equal(call(DISPLAY, 'getRemoveMode()I', display), 0);
assert.deepEqual(call(DISPLAY, 'getReportedHdrTypes()[I', display).$data, [1]);
assert.deepEqual(call(DISPLAY, 'getSupportedColorModes()[I', display).$data, [0, 7, 9]);
assert.equal(call(DISPLAY, 'getSupportedWideColorGamut()[Landroid/graphics/ColorSpace;', display).$data.length, 0);

assert.equal(call(DISPLAY, 'isPublicPresentation()Z', display), false);
assert.equal(call(DISPLAY, 'isTrusted()Z', display), true);
assert.equal(call(DISPLAY, 'hasAccess(I)Z', display, [1000]), true);
display.$display.trusted = false;
assert.equal(call(DISPLAY, 'hasAccess(I)Z', display, [1000]), true);
assert.equal(call(DISPLAY, 'hasAccess(I)Z', display, [2000]), false);

assert.equal(stat(DISPLAY, 'hasAccess(IIII)Z', [0, 0, 0, 0]), true);
assert.equal(stat(DISPLAY, 'typeToString(I)Ljava/lang/String;', [1]), 'INTERNAL');
assert.equal(stat(DISPLAY, 'typeToString(I)Ljava/lang/String;', [5]), 'VIRTUAL');
assert.equal(stat(DISPLAY, 'typeToString(I)Ljava/lang/String;', [9]), 'UNKNOWN');
assert.equal(stat(DISPLAY, 'stateToString(I)Ljava/lang/String;', [2]), 'ON');
assert.equal(stat(DISPLAY, 'stateToString(I)Ljava/lang/String;', [4]), 'DOZE_SUSPEND');
assert.equal(stat(DISPLAY, 'isSuspendedState(I)Z', [4]), true);
assert.equal(stat(DISPLAY, 'isSuspendedState(I)Z', [6]), true);
assert.equal(stat(DISPLAY, 'isSuspendedState(I)Z', [2]), false);
assert.equal(stat(DISPLAY, 'isDozeState(I)Z', [3]), true);
assert.equal(stat(DISPLAY, 'isDozeState(I)Z', [2]), false);
assert.equal(stat(DISPLAY, 'isActiveState(I)Z', [2]), true);
assert.equal(stat(DISPLAY, 'isActiveState(I)Z', [1]), false);
assert.equal(stat(DISPLAY, 'isOffState(I)Z', [1]), true);
assert.equal(stat(DISPLAY, 'isOffState(I)Z', [2]), false);
assert.equal(stat(DISPLAY, 'isOnState(I)Z', [2]), true);
}

/* 44. ActivityInfo：主题/宽高比、配置变更换算、方向判定与字符串映射 */
{
const AI = 'Landroid/content/pm/ActivityInfo;';
const aiDef = defOf(AI);
const info = {};
aiDef.methods.get('<init>()V')(info, [], vm);
assert.equal(call(AI, 'getThemeResource()I', info), 0);
info.theme = 0x7f0e0001;
assert.equal(call(AI, 'getThemeResource()I', info), 0x7f0e0001);

assert.equal(call(AI, 'getMaxAspectRatio()F', info), 0);
call(AI, 'setMaxAspectRatio(F)V', info, [1.86]);
assert.equal(call(AI, 'getMaxAspectRatio()F', info), 1.86);
assert.equal(call(AI, 'hasFixedAspectRatio()Z', info), true);
call(AI, 'setMinAspectRatio(F)V', info, [1.2]);
assert.equal(call(AI, 'getMinAspectRatio()F', info), 1.2);
assert.equal(call(AI, 'getManifestMinAspectRatio()F', info), 1.2);
info.manifestMinAspectRatio = 1.1;
assert.equal(call(AI, 'getManifestMinAspectRatio()F', info), 1.1);

info.flags = 0;
assert.equal(call(AI, 'supportsPictureInPicture()Z', info), false);
info.flags = 0x00040000;
assert.equal(call(AI, 'supportsPictureInPicture()Z', info), true);
info.supportsPictureInPicture = false;
assert.equal(call(AI, 'supportsPictureInPicture()Z', info), false);
delete info.supportsPictureInPicture;

info.configChanges = 0;
assert.equal(call(AI, 'supportsSizeChanges()I', info), 0);
info.configChanges = 0x0400;
assert.equal(call(AI, 'supportsSizeChanges()I', info), 1);
info.supportsSizeChanges = 2;
assert.equal(call(AI, 'supportsSizeChanges()I', info), 2);
delete info.supportsSizeChanges;

info.flags = 0x20000000;
assert.equal(call(AI, 'neverSandboxDisplayApis()Z', info), true);
info.flags = 0x40000000;
assert.equal(call(AI, 'alwaysSandboxDisplayApis()Z', info), true);
info.alwaysSandboxDisplayApis = false;
assert.equal(call(AI, 'alwaysSandboxDisplayApis()Z', info), false);
delete info.alwaysSandboxDisplayApis;

info.screenOrientation = 1;
info.configChanges = 0;
assert.equal(call(AI, 'isFixedOrientation()Z', info), true);
info.configChanges = 0x0080;
assert.equal(call(AI, 'isFixedOrientation()Z', info), false);
info.screenOrientation = 6;
info.configChanges = 0;
assert.equal(call(AI, 'isFixedOrientation()Z', info), true);
info.screenOrientation = 4;
assert.equal(call(AI, 'isFixedOrientation()Z', info), false);

assert.equal(stat(AI, 'isFixedOrientationPortrait(I)Z', [1]), true);
assert.equal(stat(AI, 'isFixedOrientationPortrait(I)Z', [9]), true);
assert.equal(stat(AI, 'isFixedOrientationPortrait(I)Z', [0]), false);
assert.equal(stat(AI, 'isFixedOrientationLandscape(I)Z', [8]), true);
assert.equal(stat(AI, 'isFixedOrientationLandscape(I)Z', [1]), false);
assert.equal(stat(AI, 'reverseOrientation(I)I', [1]), 9);
assert.equal(stat(AI, 'reverseOrientation(I)I', [9]), 1);
assert.equal(stat(AI, 'reverseOrientation(I)I', [0]), 8);
assert.equal(stat(AI, 'reverseOrientation(I)I', [8]), 0);
assert.equal(stat(AI, 'reverseOrientation(I)I', [5]), 5);

info.configChanges = 0x0400 | 0x0800 | 0x0080;
assert.equal(call(AI, 'getRealConfigChanged()I', info), 0x0080);
const javaBits = 0x0001 | 0x4000 | 0x40000000;
assert.equal(stat(AI, 'activityInfoConfigJavaToNative(I)I', [javaBits]), javaBits);
assert.equal(stat(AI, 'activityInfoConfigNativeToJava(I)I', [javaBits]), javaBits);

assert.equal(stat(AI, 'isResizeableMode(I)Z', [1]), true);
assert.equal(stat(AI, 'isResizeableMode(I)Z', [4]), true);
assert.equal(stat(AI, 'isResizeableMode(I)Z', [0]), false);
assert.equal(stat(AI, 'isResizeableMode(I)Z', [5]), false);
assert.equal(stat(AI, 'isPreserveOrientationMode(I)Z', [1]), true);
assert.equal(stat(AI, 'isPreserveOrientationMode(I)Z', [5]), false);
assert.equal(stat(AI, 'lockTaskLaunchModeToString(I)Ljava/lang/String;', [0]), 'LOCK_TASK_LAUNCH_MODE_DEFAULT');
assert.equal(stat(AI, 'lockTaskLaunchModeToString(I)Ljava/lang/String;', [3]), 'LOCK_TASK_LAUNCH_MODE_ALWAYS');
assert.equal(stat(AI, 'lockTaskLaunchModeToString(I)Ljava/lang/String;', [9]), 'LOCK_TASK_LAUNCH_MODE_DEFAULT');
assert.equal(stat(AI, 'resizeModeToString(I)Ljava/lang/String;', [1]), 'RESIZE_MODE_RESIZEABLE');
assert.equal(stat(AI, 'resizeModeToString(I)Ljava/lang/String;', [9]), 'RESIZE_MODE_UNRESIZEABLE');
assert.equal(stat(AI, 'sizeChangesSupportModeToString(I)Ljava/lang/String;', [1]), 'SIZE_CHANGES_SUPPORTED');
assert.equal(stat(AI, 'screenOrientationToString(I)Ljava/lang/String;', [-1]), 'SCREEN_ORIENTATION_UNSPECIFIED');
assert.equal(stat(AI, 'screenOrientationToString(I)Ljava/lang/String;', [0]), 'SCREEN_ORIENTATION_LANDSCAPE');
assert.equal(stat(AI, 'screenOrientationToString(I)Ljava/lang/String;', [1]), 'SCREEN_ORIENTATION_PORTRAIT');
assert.equal(stat(AI, 'screenOrientationToString(I)Ljava/lang/String;', [14]), 'SCREEN_ORIENTATION_LOCKED');
assert.equal(stat(AI, 'colorModeToString(I)Ljava/lang/String;', [0]), 'COLOR_MODE_DEFAULT');
assert.equal(stat(AI, 'colorModeToString(I)Ljava/lang/String;', [4]), 'COLOR_MODE_DISPLAY_P3');

const printer = { lines: [], println(text) { this.lines.push(text); } };
info.name = 'com.example.Main';
call(AI, 'dump(Landroid/util/Printer;Ljava/lang/String;)V', info, [printer, '+']);
assert.ok(printer.lines[0].includes('ActivityInfo{com.example.Main'));
call(AI, 'dump(Landroid/util/Printer;Ljava/lang/String;I)V', info, [printer, '+', 0]);
assert.equal(printer.lines.length, 2);
assert.equal(call(AI, 'describeContents()I', info), 0);

const copied = {};
aiDef.methods.get('<init>(Landroid/content/pm/ActivityInfo;)V')(copied, [info], vm);
assert.equal(copied.theme, 0x7f0e0001);
assert.equal(copied.name, 'com.example.Main');
assert.equal(copied.maxAspectRatio, 1.86);

assert.equal(stat(AI, 'isTranslucentOrFloating(Landroid/content/res/TypedArray;)Z',
  [{ $peer: { values: new Map([[0x0101005a, true]]) } }]), true);
assert.equal(stat(AI, 'isTranslucentOrFloating(Landroid/content/res/TypedArray;)Z',
  [{ $peer: { values: new Map() } }]), false);
assert.equal(stat(AI, 'isTranslucentOrFloating(Landroid/content/res/TypedArray;)Z',
  [{ $peer: { windowIsTranslucent: true } }]), true);
}

/* 45. Resources：impl/loader、预加载缓存、显示调整、配置差量与静态主题选择 */
{
const RES = 'Landroid/content/res/Resources;';
const resources = {};
const resourcesStateOf = (target) => target.$res;
const resState = () => resourcesStateOf(resources);

assert.equal(stat(RES, 'selectDefaultTheme(II)I', [0, 5]), 5);
assert.equal(stat(RES, 'selectDefaultTheme(II)I', [7, 5]), 7);
assert.equal(stat(RES, 'selectSystemTheme(IIIIII)I', [0, 0, 0, 3, 4, 0x20]), 4);
assert.equal(stat(RES, 'selectSystemTheme(IIIIII)I', [0, 0, 0, 3, 4, 0x10]), 3);
assert.equal(stat(RES, 'selectSystemTheme(IIIIII)I', [9, 0, 0, 3, 4, 0x20]), 9);
assert.equal(stat(RES, 'selectSystemTheme(IIIIII)I', [0, 5, 0, 3, 4, 0x20]), 5);
assert.equal(stat(RES, 'selectSystemTheme(IIIIII)I', [0, 0, 6, 3, 4, 0x20]), 6);

const loader = { $peer: { name: 'class-loader' } };
call(RES, '<init>(Ljava/lang/ClassLoader;)V', resources, [loader]);
assert.ok(call(RES, 'getClassLoader()Ljava/lang/ClassLoader;', resources) === loader);

const impl = { $peer: { name: 'impl' } };
call(RES, 'setImpl(Landroid/content/res/ResourcesImpl;)V', resources, [impl]);
assert.ok(call(RES, 'getImpl()Landroid/content/res/ResourcesImpl;', resources) === impl);
const callbacks = { $peer: { name: 'callbacks' } };
call(RES, 'setCallbacks(Landroid/content/res/Resources$UpdateCallbacks;)V', resources, [callbacks]);
assert.ok(resState().callbacks === callbacks);

const inflater = call(RES, 'getDrawableInflater()Landroid/graphics/drawable/DrawableInflater;', resources);
assert.ok(inflater.$peer.resources === resources);
const animatorCache = call(RES, 'getAnimatorCache()Landroid/content/res/ConfigurationBoundResourceCache;', resources);
const stateCache = call(RES, 'getStateListAnimatorCache()Landroid/content/res/ConfigurationBoundResourceCache;', resources);
assert.ok(animatorCache !== stateCache);
assert.ok(animatorCache.$peer.entries instanceof Map);

call(RES, 'preloadFonts(I)V', resources, [7]);
call(RES, 'preloadFonts(I)V', resources, [8]);
assert.deepEqual(resState().preloadedFonts, [7, 8]);

const complex = call(RES, 'loadComplexColor(Landroid/util/TypedValue;ILandroid/content/res/Resources$Theme;)Landroid/content/res/ComplexColor;',
  resources, [{ $peer: { data: 0x11223344 } }, 100]);
assert.equal(complex.$peer.color, 0x11223344);
assert.ok(call(RES, 'loadComplexColor(Landroid/util/TypedValue;ILandroid/content/res/Resources$Theme;)Landroid/content/res/ComplexColor;',
  resources, [{ $peer: { data: 0x11223344 } }, 100]) === complex);

const compatibility = { $peer: { applicationScale: 2 } };
call(RES, 'updateConfiguration(Landroid/content/res/Configuration;Landroid/util/DisplayMetrics;Landroid/content/res/CompatibilityInfo;)V',
  resources, [{ $peer: { orientation: 2 } }, { $peer: { density: 3 } }, compatibility]);
assert.ok(resState().compatibilityInfo === compatibility);

const adjustments = call(RES, 'getDisplayAdjustments()Landroid/view/DisplayAdjustments;', resources);
assert.ok(call(RES, 'getDisplayAdjustments()Landroid/view/DisplayAdjustments;', resources) === adjustments);
assert.equal(call(RES, 'hasOverrideDisplayAdjustments()Z', resources), false);
const consumer = { accept() {} };
call(RES, 'overrideDisplayAdjustments(Ljava/util/function/Consumer;)V', resources, [consumer]);
assert.equal(call(RES, 'hasOverrideDisplayAdjustments()Z', resources), true);
call(RES, 'overrideDisplayAdjustments(Ljava/util/function/Consumer;)V', resources, [null]);
assert.equal(call(RES, 'hasOverrideDisplayAdjustments()Z', resources), false);

resState().sizeConfigurations = [1, 2, 3];
assert.equal(call(RES, 'getSizeConfigurations()[Landroid/content/res/Configuration;', resources).$data.length, 3);

const compatibility2 = { $peer: { applicationScale: 1 } };
call(RES, 'setCompatibilityInfo(Landroid/content/res/CompatibilityInfo;)V', resources, [compatibility2]);
assert.ok(call(RES, 'getCompatibilityInfo()Landroid/content/res/CompatibilityInfo;', resources) === compatibility2);

resState().lastResourceResolution = 'com.example:string/app_name';
assert.equal(call(RES, 'getLastResourceResolution()Ljava/lang/String;', resources), 'com.example:string/app_name');

call(RES, 'startPreloading()V', resources);
assert.equal(resState().preloading, true);
call(RES, 'finishPreloading()V', resources);
assert.equal(resState().preloading, false);
const preloaded = call(RES, 'getPreloadedDrawables()Landroid/util/LongSparseArray;', resources);
assert.ok(call(RES, 'getPreloadedDrawables()Landroid/util/LongSparseArray;', resources) === preloaded);
assert.ok(preloaded.$peer.entries instanceof Map);

const currentConfig = vm.resources?.getConfiguration?.() ?? {};
const changed = { $peer: { ...currentConfig, orientation: Number(currentConfig.orientation ?? 0) + 1 } };
assert.equal(call(RES, 'calcConfigChanges(Landroid/content/res/Configuration;)I', resources, [changed]) & 0x0080, 0x0080);
const densityChanged = { $peer: { ...currentConfig, densityDpi: Number(currentConfig.densityDpi ?? 0) + 1 } };
assert.equal(call(RES, 'calcConfigChanges(Landroid/content/res/Configuration;)I', resources, [densityChanged]) & 0x1000, 0x1000);

assert.equal(call(RES, 'getLoaders()Ljava/util/List;', resources).$peer.items.length, 0);
const loaderA = { $peer: { name: 'a' } };
const loaderB = { $peer: { name: 'b' } };
call(RES, 'addLoaders([Landroid/content/res/loader/ResourcesLoader;)V', resources,
  [vm.newArray('[Landroid/content/res/loader/ResourcesLoader;', 2, [loaderA, loaderB])]);
assert.equal(call(RES, 'getLoaders()Ljava/util/List;', resources).$peer.items.length, 2);
call(RES, 'removeLoaders([Landroid/content/res/loader/ResourcesLoader;)V', resources,
  [vm.newArray('[Landroid/content/res/loader/ResourcesLoader;', 1, [loaderA])]);
assert.equal(call(RES, 'getLoaders()Ljava/util/List;', resources).$peer.items.length, 1);
call(RES, 'clearLoaders()V', resources);
assert.equal(call(RES, 'getLoaders()Ljava/util/List;', resources).$peer.items.length, 0);

assert.equal(stat(RES, 'resourceHasPackage(I)Z', [0x7f010001]), true);
assert.equal(stat(RES, 'resourceHasPackage(I)Z', [0x00010001]), false);

const typedArray = stat(RES, 'obtainAttributes(Landroid/content/res/Resources;Landroid/content/res/Resources$Theme;Landroid/util/AttributeSet;[I)Landroid/content/res/TypedArray;',
  [null, null, null, intArray([0x01010098])]);
assert.ok(typedArray.$peer);

stat(RES, 'updateSystemConfiguration(Landroid/content/res/Configuration;Landroid/util/DisplayMetrics;Landroid/content/res/CompatibilityInfo;)V',
  [{ $peer: { orientation: 1, densityDpi: 420 } }, { $peer: { density: 2.5 } }, null]);
assert.equal(vm.systemConfiguration.orientation, 1);
assert.equal(vm.systemDisplayMetrics.density, 2.5);
}

/* 46. UsbManager：设备/配件授权、功能位换算、控制 fd 与 HAL 元数据 */
{
const USB = 'Landroid/hardware/usb/UsbManager;';
const manager = {};
call(USB, '<init>(Landroid/content/Context;Landroid/hardware/usb/IUsbManager;)V', manager, [null, null]);

const device = { $peer: { deviceId: 42 } };
assert.equal(call(USB, 'hasPermission(Landroid/hardware/usb/UsbDevice;)Z', manager, [device]), false);
call(USB, 'grantPermission(Landroid/hardware/usb/UsbDevice;)V', manager, [device]);
assert.equal(call(USB, 'hasPermission(Landroid/hardware/usb/UsbDevice;)Z', manager, [device]), true);
const otherDevice = { $peer: { deviceId: 43 } };
call(USB, 'grantPermission(Landroid/hardware/usb/UsbDevice;I)V', manager, [otherDevice, 10]);
assert.equal(call(USB, 'hasPermission(Landroid/hardware/usb/UsbDevice;)Z', manager, [otherDevice]), false);
assert.equal(manager.$usb.devicePermissions.has('43:10'), true);
call(USB, 'grantPermission(Landroid/hardware/usb/UsbDevice;Ljava/lang/String;)V', manager, [otherDevice, 'com.example']);
assert.equal(manager.$usb.devicePermissions.has('43:com.example'), true);

const accessory = { $peer: { description: 'usb-accessory' } };
assert.equal(call(USB, 'hasPermission(Landroid/hardware/usb/UsbAccessory;)Z', manager, [accessory]), false);
const accessoryFd = call(USB, 'openAccessory(Landroid/hardware/usb/UsbAccessory;)Landroid/os/ParcelFileDescriptor;', manager, [accessory]);
assert.equal(accessoryFd.$peer.kind, 'accessory');
assert.equal(call(USB, 'hasPermission(Landroid/hardware/usb/UsbAccessory;)Z', manager, [accessory]), true);
assert.equal(call(USB, 'openAccessory(Landroid/hardware/usb/UsbAccessory;)Landroid/os/ParcelFileDescriptor;', manager, [null]), null);

let permissionCallbacks = 0;
const intent = { $peer: { send() { permissionCallbacks += 1; } } };
const requestDevice = { $peer: { deviceId: 44 } };
call(USB, 'requestPermission(Landroid/hardware/usb/UsbDevice;Landroid/app/PendingIntent;)V', manager, [requestDevice, intent]);
assert.equal(permissionCallbacks, 1);
assert.equal(call(USB, 'hasPermission(Landroid/hardware/usb/UsbDevice;)Z', manager, [requestDevice]), true);
const requestAccessory = { $peer: { description: 'requested-accessory' } };
call(USB, 'requestPermission(Landroid/hardware/usb/UsbAccessory;Landroid/app/PendingIntent;)V', manager, [requestAccessory, intent]);
assert.equal(permissionCallbacks, 2);

const controlFd = call(USB, 'getControlFd(J)Landroid/os/ParcelFileDescriptor;', manager, [5n]);
assert.ok(call(USB, 'getControlFd(J)Landroid/os/ParcelFileDescriptor;', manager, [5n]) === controlFd);
assert.equal(controlFd.$peer.kind, 'control');

assert.equal(call(USB, 'isFunctionEnabled(Ljava/lang/String;)Z', manager, ['mtp']), false);
call(USB, 'setCurrentFunction(Ljava/lang/String;Z)V', manager, ['mtp', true]);
assert.equal(call(USB, 'isFunctionEnabled(Ljava/lang/String;)Z', manager, ['mtp']), true);
call(USB, 'setCurrentFunctions(J)V', manager, [4n | 8n]);
assert.equal(call(USB, 'getCurrentFunctions()J', manager), 12n);
assert.equal(call(USB, 'isFunctionEnabled(Ljava/lang/String;)Z', manager, ['rndis']), true);
assert.equal(call(USB, 'isFunctionEnabled(Ljava/lang/String;)Z', manager, ['mtp']), false);
call(USB, 'setScreenUnlockedFunctions(J)V', manager, [16n]);
assert.equal(call(USB, 'getScreenUnlockedFunctions()J', manager), 16n);

assert.equal(call(USB, 'getUsbBandwidthMbps()I', manager), 480);
assert.equal(call(USB, 'getGadgetHalVersion()I', manager), 2);
assert.equal(call(USB, 'getUsbHalVersion()I', manager), 13);
call(USB, 'resetUsbGadget()V', manager);
assert.equal(call(USB, 'getCurrentFunctions()J', manager), 0n);
assert.equal(manager.$usb.resetCount, 1);
assert.equal(call(USB, 'enableUsbDataSignal(Z)Z', manager, [false]), true);
assert.equal(call(USB, 'enableUsbDataSignal(Z)Z', manager, [true]), false);

assert.equal(call(USB, 'getPorts()Ljava/util/List;', manager).$peer.items.length, 0);
const handler = { $peer: { className: 'com.example.Handler' } };
call(USB, 'setUsbDeviceConnectionHandler(Landroid/content/ComponentName;)V', manager, [handler]);
assert.ok(manager.$usb.connectionHandler === handler);

assert.equal(stat(USB, 'areSettableFunctions(J)Z', [0xffn]), true);
assert.equal(stat(USB, 'areSettableFunctions(J)Z', [0x100n]), false);
assert.equal(stat(USB, 'usbFunctionsToString(J)Ljava/lang/String;', [0n]), 'none');
assert.equal(stat(USB, 'usbFunctionsToString(J)Ljava/lang/String;', [1n | 4n]), 'mtp,rndis');
assert.equal(stat(USB, 'usbFunctionsFromString(Ljava/lang/String;)J', ['mtp,rndis']), 5n);
assert.equal(stat(USB, 'usbFunctionsFromString(Ljava/lang/String;)J', ['none']), 0n);
assert.equal(stat(USB, 'usbFunctionsFromString(Ljava/lang/String;)J', ['4']), 4n);
assert.equal(stat(USB, 'usbSpeedToBandwidth(I)I', [1]), 1);
assert.equal(stat(USB, 'usbSpeedToBandwidth(I)I', [3]), 480);
assert.equal(stat(USB, 'usbSpeedToBandwidth(I)I', [5]), 5000);
assert.equal(stat(USB, 'usbSpeedToBandwidth(I)I', [9]), 0);
assert.equal(stat(USB, 'usbGadgetHalVersionToString(I)Ljava/lang/String;', [1]), 'USB_GADGET_HAL_V1_0');
assert.equal(stat(USB, 'usbGadgetHalVersionToString(I)Ljava/lang/String;', [9]), 'USB_GADGET_HAL_VERSION_UNKNOWN');
}

/* 47. SignalStrength：各制式状态、构造/Parcel/Bundle 往返与 level 重算 */
{
const SIG = 'Landroid/telephony/SignalStrength;';
const strength = {};
call(SIG, '<init>()V', strength);
assert.equal(call(SIG, 'getLevel()I', strength), 4);
assert.equal(call(SIG, 'getAsuLevel()I', strength), 97);
assert.equal(call(SIG, 'getDbm()I', strength), -50);
assert.equal(call(SIG, 'getGsmLevel()I', strength), 4);
assert.equal(call(SIG, 'getGsmAsuLevel()I', strength), 97);
assert.equal(call(SIG, 'getGsmSignalStrength()I', strength), 31);
assert.equal(call(SIG, 'getCdmaLevel()I', strength), 0);
assert.equal(call(SIG, 'getCdmaDbm()I', strength), -1);
assert.equal(call(SIG, 'getCdmaAsuLevel()I', strength), 16);
assert.equal(call(SIG, 'getEvdoLevel()I', strength), 0);
assert.equal(call(SIG, 'getEvdoAsuLevel()I', strength), 16);
assert.equal(call(SIG, 'getLteLevel()I', strength), 4);
assert.equal(call(SIG, 'getLteDbm()I', strength), -50);
assert.equal(call(SIG, 'getLteAsuLevel()I', strength), 97);
assert.equal(call(SIG, 'getLteSignalStrength()I', strength), 31);
assert.equal(call(SIG, 'getLteRsrp()I', strength), -50);
assert.equal(call(SIG, 'getLteRsrq()I', strength), -10);
assert.equal(call(SIG, 'getLteRssnr()I', strength), 300);
assert.equal(call(SIG, 'getLteCqi()I', strength), 15);
assert.equal(call(SIG, 'getNrLevel()I', strength), 4);
assert.equal(call(SIG, 'getTdScdmaDbm()I', strength), -50);
assert.equal(call(SIG, 'getTdScdmaLevel()I', strength), 4);
assert.equal(call(SIG, 'getTdScdmaAsuLevel()I', strength), 97);
assert.equal(call(SIG, 'getWcdmaRscp()I', strength), -50);
assert.equal(call(SIG, 'getWcdmaDbm()I', strength), -50);
assert.equal(call(SIG, 'getWcdmaLevel()I', strength), 4);
assert.equal(call(SIG, 'getWcdmaAsuLevel()I', strength), 97);
assert.equal(call(SIG, 'isGsm()Z', strength), true);
assert.equal(call(SIG, 'describeContents()I', strength), 0);
assert.ok(call(SIG, 'getTimestampMillis()J', strength) > 0n);

strength.$ss.lte.rsrp = -120;
strength.$ss.lte.rsrq = -25;
strength.$ss.gsm.dbm = -110;
call(SIG, 'updateLevel(Landroid/os/PersistableBundle;Landroid/telephony/ServiceState;)V', strength, [null, null]);
assert.equal(call(SIG, 'getLteLevel()I', strength), 1);
assert.equal(call(SIG, 'getGsmLevel()I', strength), 0);
assert.equal(call(SIG, 'getLevel()I', strength), 4);

const composite = {};
call(SIG, '<init>(Landroid/telephony/CellSignalStrengthCdma;Landroid/telephony/CellSignalStrengthGsm;Landroid/telephony/CellSignalStrengthWcdma;Landroid/telephony/CellSignalStrengthTdscdma;Landroid/telephony/CellSignalStrengthLte;Landroid/telephony/CellSignalStrengthNr;)V',
  composite, [
    { $peer: { level: 2, dbm: -90, ecio: -5, asu: 8 } },
    { $peer: { level: 3, dbm: -80, asu: 20, signalStrength: 20, bitErrorRate: 1 } },
    { $peer: { level: 2, dbm: -100, rscp: -100, asu: 16 } },
    { $peer: { level: 3, dbm: -85 } },
    { $peer: { level: 1, rsrp: -120, rsrq: -20 } },
    { $peer: { level: 2, dbm: -90 } },
  ]);
assert.equal(call(SIG, 'getCdmaLevel()I', composite), 2);
assert.equal(call(SIG, 'getGsmLevel()I', composite), 3);
assert.equal(call(SIG, 'getGsmSignalStrength()I', composite), 20);
assert.equal(call(SIG, 'getWcdmaLevel()I', composite), 2);
assert.equal(call(SIG, 'getTdScdmaLevel()I', composite), 3);
assert.equal(call(SIG, 'getLteLevel()I', composite), 1);
assert.equal(call(SIG, 'getNrLevel()I', composite), 2);

const hidl1 = {};
call(SIG, '<init>(Landroid/hardware/radio/V1_0/SignalStrength;)V', hidl1,
  [{ $peer: { gw: { signalStrength: 20, bitErrorRate: 2 } } }]);
assert.equal(call(SIG, 'getGsmSignalStrength()I', hidl1), 20);
assert.equal(call(SIG, 'getGsmDbm()I', hidl1), -73);
assert.equal(call(SIG, 'getGsmLevel()I', hidl1), 4);
const hidl2 = {};
call(SIG, '<init>(Landroid/hardware/radio/V1_2/SignalStrength;)V', hidl2,
  [{ $peer: { gsm: { signalStrength: 10 }, lte: { rsrp: -100 } } }]);
assert.equal(call(SIG, 'getGsmDbm()I', hidl2), -93);
assert.equal(call(SIG, 'getGsmLevel()I', hidl2), 2);
assert.equal(call(SIG, 'getLteLevel()I', hidl2), 3);
const hidl4 = {};
call(SIG, '<init>(Landroid/hardware/radio/V1_4/SignalStrength;)V', hidl4,
  [{ $peer: { lte: { rsrp: -118, rsrq: -22 } } }]);
assert.equal(call(SIG, 'getLteLevel()I', hidl4), 1);
const hidl6 = {};
call(SIG, '<init>(Landroid/hardware/radio/V1_6/SignalStrength;)V', hidl6,
  [{ $peer: { nr: { ssRsrp: -95 }, lte: { rsrp: -90 } } }]);
assert.equal(call(SIG, 'getNrLevel()I', hidl6), 2);
assert.equal(call(SIG, 'getLteLevel()I', hidl6), 4);

const copied = {};
call(SIG, '<init>(Landroid/telephony/SignalStrength;)V', copied, [composite]);
assert.equal(call(SIG, 'getLteLevel()I', copied), 1);
const copiedAgain = {};
call(SIG, 'copyFrom(Landroid/telephony/SignalStrength;)V', copiedAgain, [composite]);
assert.equal(call(SIG, 'getNrLevel()I', copiedAgain), 2);

composite.$ss.timestampMillis = 123456789;
const parcel = { $peer: {} };
call(SIG, 'writeToParcel(Landroid/os/Parcel;I)V', composite, [parcel, 0]);
const restored = {};
call(SIG, '<init>(Landroid/os/Parcel;)V', restored, [parcel]);
assert.equal(call(SIG, 'getLteLevel()I', restored), 1);
assert.equal(call(SIG, 'getTimestampMillis()J', restored), 123456789n);

const bundle = { $peer: {} };
call(SIG, 'fillInNotifierBundle(Landroid/os/Bundle;)V', composite, [bundle]);
assert.equal(bundle.$peer.SignalStrength.lte.level, 1);
assert.equal(bundle.$peer.timestampMillis, 123456789);
const fromBundle = stat(SIG, 'newFromBundle(Landroid/os/Bundle;)Landroid/telephony/SignalStrength;', [bundle]);
assert.equal(fromBundle.$peer.$ss.lte.level, 1);

const lteCells = call(SIG, 'getCellSignalStrengths(Ljava/lang/Class;)Ljava/util/List;', composite,
  [{ $descriptor: 'Landroid/telephony/CellSignalStrengthLte;' }]);
assert.equal(lteCells.$peer.items.length, 1);
assert.equal(lteCells.$peer.items[0].$peer.level, 1);
const allCells = call(SIG, 'getCellSignalStrengths(Ljava/lang/Class;)Ljava/util/List;', composite, [null]);
assert.equal(allCells.$peer.items.length, 6);
}

/* 48. TextUtils：空值/大小写/省略号、范围打包与 span 工具 */
{
const TU = 'Landroid/text/TextUtils;';
const tu = (key, args = []) => stat(TU, key, args);

assert.equal(tu('getEllipsisString(Landroid/text/TextUtils$TruncateAt;)Ljava/lang/String;', [{ $peer: { name: 'END' } }]), '\u2026');
assert.equal(tu('getEllipsisString(Landroid/text/TextUtils$TruncateAt;)Ljava/lang/String;', [{ $peer: { name: 'MARQUEE' } }]), '');
assert.equal(tu('nullIfEmpty(Ljava/lang/String;)Ljava/lang/String;', ['']), null);
assert.equal(tu('nullIfEmpty(Ljava/lang/String;)Ljava/lang/String;', ['x']), 'x');
assert.equal(tu('emptyIfNull(Ljava/lang/String;)Ljava/lang/String;', [null]), '');
assert.equal(tu('firstNotEmpty(Ljava/lang/String;Ljava/lang/String;)Ljava/lang/String;', ['', 'b']), 'b');
assert.equal(tu('firstNotEmpty(Ljava/lang/String;Ljava/lang/String;)Ljava/lang/String;', ['a', 'b']), 'a');
assert.equal(tu('length(Ljava/lang/String;)I', ['abc']), 3);
assert.equal(tu('length(Ljava/lang/String;)I', [null]), 0);
assert.equal(tu('safeIntern(Ljava/lang/String;)Ljava/lang/String;', ['x']), 'x');
assert.equal(tu('toUpperCase(Ljava/util/Locale;Ljava/lang/CharSequence;Z)Ljava/lang/CharSequence;',
  [{ $peer: { language: 'en', country: 'US' } }, 'abc', false]), 'ABC');

let ellipsized = null;
const ellipsisResult = tu('ellipsize(Ljava/lang/CharSequence;Landroid/text/TextPaint;FLandroid/text/TextUtils$TruncateAt;ZLandroid/text/TextUtils$EllipsizeCallback;Landroid/text/TextDirectionHeuristic;Ljava/lang/String;)Ljava/lang/CharSequence;',
  ['abcdefghij', null, 16, { $peer: { name: 'END' } }, false,
    { $peer: { ellipsized(start, end) { ellipsized = [start, end]; } } }, null, '\u2026']);
assert.equal(ellipsisResult, 'a\u2026');
assert.deepEqual(ellipsized, [1, 10]);
assert.equal(tu('ellipsize(Ljava/lang/CharSequence;Landroid/text/TextPaint;FLandroid/text/TextUtils$TruncateAt;ZLandroid/text/TextUtils$EllipsizeCallback;Landroid/text/TextDirectionHeuristic;Ljava/lang/String;)Ljava/lang/CharSequence;',
  ['abc', null, 800, null, false, null, null, '\u2026']), 'abc');
assert.equal(tu('commaEllipsize(Ljava/lang/CharSequence;Landroid/text/TextPaint;FLjava/lang/String;Ljava/lang/String;Landroid/text/TextDirectionHeuristic;)Ljava/lang/CharSequence;',
  ['abcdefghij', null, 16, 'more', null, null]), 'a\u2026');
assert.equal(tu('commaEllipsize(Ljava/lang/CharSequence;Landroid/text/TextPaint;FLjava/lang/String;Ljava/lang/String;Landroid/text/TextDirectionHeuristic;)Ljava/lang/CharSequence;',
  ['abcdefghij', null, 16, 'one', '2 more', null]), 'a\u2026, 2 more');

assert.equal(tu('isPrintableAscii(C)Z', [65]), true);
assert.equal(tu('isPrintableAscii(C)Z', [10]), false);
assert.equal(tu('isPrintableAsciiOnly(Ljava/lang/CharSequence;)Z', ['Hello']), true);
assert.equal(tu('isPrintableAsciiOnly(Ljava/lang/CharSequence;)Z', ['Hé']), false);
assert.equal(tu('delimitedStringContains(Ljava/lang/String;CLjava/lang/String;)Z', ['a,b,c', 44, 'b']), true);
assert.equal(tu('delimitedStringContains(Ljava/lang/String;CLjava/lang/String;)Z', ['a,b,c', 44, 'd']), false);

const spans = vm.newArray('[Ljava/lang/Object;', 2, [
  { $peer: { start: 0, end: 0 } },
  { $peer: { start: 1, end: 3 } },
]);
const filteredSpans = tu('removeEmptySpans([Ljava/lang/Object;Landroid/text/Spanned;Ljava/lang/Class;)[Ljava/lang/Object;', [spans, null, null]);
assert.equal(filteredSpans.$data.length, 1);

const packed = tu('packRangeInLong(II)J', [5, 9]);
assert.equal(tu('unpackRangeStartFromLong(J)I', [packed]), 5);
assert.equal(tu('unpackRangeEndFromLong(J)I', [packed]), 9);

assert.equal(tu('formatSelectedCount(I)Ljava/lang/CharSequence;', [3]), '3 selected');
assert.equal(tu('formatSimple(Ljava/lang/String;[Ljava/lang/Object;)Ljava/lang/String;',
  ['a %s b %d', vm.newArray('[Ljava/lang/Object;', 2, ['x', 7])]), 'a x b 7');
assert.equal(tu('hasStyleSpan(Landroid/text/Spanned;)Z', [{ $peer: { spans: [{ $descriptor: 'Landroid/text/style/StyleSpan;' }] } }]), true);
assert.equal(tu('hasStyleSpan(Landroid/text/Spanned;)Z', [{ $peer: { spans: [] } }]), false);
assert.equal(tu('trimNoCopySpans(Ljava/lang/CharSequence;)Ljava/lang/CharSequence;', ['  x  ']), 'x');

const builder = { $peer: { parts: ['text'] } };
tu('wrap(Ljava/lang/StringBuilder;Ljava/lang/String;Ljava/lang/String;)V', [builder, '[', ']']);
assert.deepEqual(builder.$peer.parts, ['[', 'text', ']']);

assert.equal(tu('trimToParcelableSize(Ljava/lang/CharSequence;)Ljava/lang/CharSequence;', ['x']), 'x');
assert.equal(tu('trimToSize(Ljava/lang/CharSequence;I)Ljava/lang/CharSequence;', ['  abc  ', 2]), 'ab');
assert.equal(tu('trimToSize(Ljava/lang/CharSequence;I)Ljava/lang/CharSequence;', [' a ', 10]), 'a');
assert.equal(tu('trimToLengthWithEllipsis(Ljava/lang/CharSequence;I)Ljava/lang/CharSequence;', ['abcdef', 4]), 'abc\u2026');
assert.equal(tu('trimToLengthWithEllipsis(Ljava/lang/CharSequence;I)Ljava/lang/CharSequence;', ['abc', 4]), 'abc');
assert.equal(tu('withoutPrefix(Ljava/lang/String;Ljava/lang/String;)Ljava/lang/String;', ['pre-value', 'pre-']), 'value');
assert.equal(tu('withoutPrefix(Ljava/lang/String;Ljava/lang/String;)Ljava/lang/String;', ['value', 'pre-']), 'value');
}

/* 49. Settings$System：按用户读写、迁移键集合、公开设置与配置应用 */
{
const SYS = 'Landroid/provider/Settings$System;';
const sys = {};
const sysCall = (key, args) => call(SYS, key, sys, args);
const setObject = () => ({ $peer: { setItems: [] } });

sysCall('putIntForUser(Landroid/content/ContentResolver;Ljava/lang/String;II)Z', [null, 'test_int', 42, 10]);
assert.equal(sysCall('getIntForUser(Landroid/content/ContentResolver;Ljava/lang/String;II)I', [null, 'test_int', 7, 10]), 42);
assert.equal(sysCall('getIntForUser(Landroid/content/ContentResolver;Ljava/lang/String;II)I', [null, 'test_int', 7, 0]), 7);
sysCall('putStringForUser(Landroid/content/ContentResolver;Ljava/lang/String;Ljava/lang/String;I)Z', [null, 'user_name', 'alice', 10]);
assert.equal(sysCall('getStringForUser(Landroid/content/ContentResolver;Ljava/lang/String;I)Ljava/lang/String;', [null, 'user_name', 10]), 'alice');
assert.equal(sysCall('getStringForUser(Landroid/content/ContentResolver;Ljava/lang/String;I)Ljava/lang/String;', [null, 'user_name', 0]), null);
sysCall('putLongForUser(Landroid/content/ContentResolver;Ljava/lang/String;JI)Z', [null, 'big_value', 1234567890123n, 11]);
assert.equal(sysCall('getLongForUser(Landroid/content/ContentResolver;Ljava/lang/String;JI)J', [null, 'big_value', 0n, 11]), 1234567890123n);
assert.equal(sysCall('getLongForUser(Landroid/content/ContentResolver;Ljava/lang/String;JI)J', [null, 'missing_long', 5n, 11]), 5n);
assert.equal(sysCall('getLongForUser(Landroid/content/ContentResolver;Ljava/lang/String;I)J', [null, 'big_value', 11]), 1234567890123n);
sysCall('putFloatForUser(Landroid/content/ContentResolver;Ljava/lang/String;FI)Z', [null, 'ratio', 1.5, 10]);
assert.equal(sysCall('getFloatForUser(Landroid/content/ContentResolver;Ljava/lang/String;FI)F', [null, 'ratio', 0, 10]), 1.5);
assert.equal(sysCall('getFloatForUser(Landroid/content/ContentResolver;Ljava/lang/String;FI)F', [null, 'ratio', 2.25, 99]), 2.25);
assert.equal(sysCall('getFloatForUser(Landroid/content/ContentResolver;Ljava/lang/String;I)F', [null, 'ratio', 10]), 1.5);
sysCall('putString(Landroid/content/ContentResolver;Ljava/lang/String;Ljava/lang/String;Z)Z', [null, 'base_name', 'base']);
assert.equal(sysCall('getStringForUser(Landroid/content/ContentResolver;Ljava/lang/String;I)Ljava/lang/String;', [null, 'base_name', 0]), 'base');

const globalSet = setObject();
sysCall('getMovedToGlobalSettings(Ljava/util/Set;)V', [globalSet]);
assert.equal(globalSet.$peer.setItems.includes('adb_enabled'), true);
const secureSet = setObject();
sysCall('getMovedToSecureSettings(Ljava/util/Set;)V', [secureSet]);
assert.equal(secureSet.$peer.setItems.includes('android_id'), true);
const nonLegacy = setObject();
sysCall('getNonLegacyMovedKeys(Ljava/util/HashSet;)V', [nonLegacy]);
assert.equal(nonLegacy.$peer.setItems.includes('wifi_display_on'), true);

sysCall('putInt(Landroid/content/ContentResolver;Ljava/lang/String;I)Z', [null, 'font_scale', 1]);
const publicKeys = setObject();
const privateKeys = setObject();
const settingsMap = { $peer: { map: new Map() } };
sysCall('putString(Landroid/content/ContentResolver;Ljava/lang/String;Ljava/lang/String;Z)Z', [null, 'font_scale', '1.5']);
sysCall('getPublicSettings(Ljava/util/Set;Ljava/util/Set;Landroid/util/ArrayMap;)V', [publicKeys, privateKeys, settingsMap]);
assert.equal(publicKeys.$peer.setItems.includes('screen_brightness'), true);
assert.equal(publicKeys.$peer.setItems.includes('font_scale'), true);
assert.equal(privateKeys.$peer.setItems.includes('android_id'), true);
assert.equal(settingsMap.$peer.map.get('font_scale'), '1.5');

const config = { $fields: new Map() };
sysCall('putFloatForUser(Landroid/content/ContentResolver;Ljava/lang/String;FI)Z', [null, 'font_scale', 1.25, 12]);
sysCall('adjustConfigurationForUser(Landroid/content/ContentResolver;Landroid/content/res/Configuration;IZ)V', [null, config, 12, true]);
assert.equal(floatBitsToNumber(config.$fields.get('Landroid/content/res/Configuration;->fontScale:F')), 1.25);
sysCall('clearConfiguration(Landroid/content/res/Configuration;)V', [config]);
assert.equal(floatBitsToNumber(config.$fields.get('Landroid/content/res/Configuration;->fontScale:F')), 1);
assert.equal(config.$fields.get('Landroid/content/res/Configuration;->densityDpi:I'), 0);

const config2 = { $fields: new Map([
  ['Landroid/content/res/Configuration;->fontScale:F', numberToFloatBits(2)],
]) };
sysCall('putConfigurationForUser(Landroid/content/ContentResolver;Landroid/content/res/Configuration;I)Z', [null, config2, 13]);
assert.equal(sysCall('getFloatForUser(Landroid/content/ContentResolver;Ljava/lang/String;FI)F', [null, 'font_scale', 0, 13]), 2);

assert.equal(sysCall('hasInterestingConfigurationChanges(I)Z', [0x40000000]), true);
assert.equal(sysCall('hasInterestingConfigurationChanges(I)Z', [0]), false);
sysCall('setShowGTalkServiceStatusForUser(Landroid/content/ContentResolver;ZI)V', [null, true, 14]);
assert.equal(sysCall('getShowGTalkServiceStatusForUser(Landroid/content/ContentResolver;I)Z', [null, 14]), true);

const cloneSet = setObject();
sysCall('getCloneToManagedProfileSettings(Ljava/util/Set;)V', [cloneSet]);
assert.equal(cloneSet.$peer.setItems.includes('screen_brightness'), true);
const cloneMap = { $peer: { map: new Map() } };
sysCall('getCloneFromParentOnValueSettings(Ljava/util/Map;)V', [cloneMap]);
assert.equal(cloneMap.$peer.map.get('font_scale'), true);

sysCall('clearProviderForTest()V', []);
assert.equal(sysCall('getIntForUser(Landroid/content/ContentResolver;Ljava/lang/String;II)I', [null, 'test_int', 7, 10]), 7);
}

/* 50. PopupWindow：屏幕裁剪/布局标志、锚点定位、decor 与 detach */
{
const PW = 'Landroid/widget/PopupWindow;';
const popup = vm.instantiate(PW, []);
const pw = popup.$peer;
const pcall = (key, args = []) => call(PW, key, pw, args);
assert.equal(pcall('isClipToScreenEnabled()Z'), false);
pcall('setClipToScreenEnabled(Z)V', [true]);
assert.equal(pcall('isClipToScreenEnabled()Z'), true);
assert.equal(pcall('getAllowScrollingAnchorParent()Z'), true);
pcall('setLayoutInScreenEnabled(Z)V', [true]);
assert.equal(pcall('isLayoutInScreenEnabled()Z'), true);
assert.equal(pcall('isLayoutInsetDecor()Z'), true);
pcall('setLayoutInsetDecor(Z)V', [false]);
assert.equal(pcall('isLayoutInsetDecor()Z'), false);
pcall('setWindowLayoutMode(II)V', [300, 400]);
assert.equal(pcall('getWidth()I'), 300);
assert.equal(pcall('getHeight()I'), 400);
pcall('setShowing(Z)V', [true]);
assert.equal(pcall('isShowing()Z'), true);
pcall('setDropDown(Z)V', [true]);
assert.equal(pw.dropDown, true);
pcall('setTransitioningToDismiss(Z)V', [true]);
assert.equal(pcall('isTransitioningToDismiss()Z'), true);
assert.equal(pcall('isShowing()Z'), false);
pcall('updateAboveAnchor(Z)V', [true]);
assert.equal(pw.aboveAnchor, true);

const params = pcall('createPopupLayoutParams(Landroid/os/IBinder;)Landroid/view/WindowManager$LayoutParams;', [null]);
assert.equal(params.$peer.type, 1000);
assert.equal(params.$peer.width, 300);
assert.equal(pcall('getDecorViewLayoutParams()Landroid/view/WindowManager$LayoutParams;'), params);

const anchor = {
  getLocationOnScreen(point) { point[0] = 10; point[1] = 500; },
  getHeight() { return 100; },
};
assert.equal(pcall('findDropDownPosition(Landroid/view/View;Landroid/view/WindowManager$LayoutParams;IIIIIZ)Z',
  [anchor, params, 0, 0, 300, 300]), 1);
assert.equal(params.$peer.y, 200);
assert.equal(pw.aboveAnchor, true);

assert.equal(pcall('hasContentView()Z'), false);
pw.contentView = { $view: { id: 'popup-content' } };
assert.equal(pcall('hasContentView()Z'), true);
assert.equal(pcall('hasDecorView()Z'), false);
pcall('update(Landroid/view/View;Landroid/view/WindowManager$LayoutParams;)V', [anchor, params]);
assert.equal(pcall('hasDecorView()Z'), true);
assert.equal(pcall('getAnchor()Landroid/view/View;'), anchor);

const listener = { onDismiss() {} };
pcall('setOnDismissListener(Landroid/widget/PopupWindow$OnDismissListener;)V', [listener]);
assert.equal(pcall('getOnDismissListener()Landroid/widget/PopupWindow$OnDismissListener;'), listener);

pcall('detachFromAnchor()V');
assert.equal(pcall('getAnchor()Landroid/view/View;'), null);
assert.equal(pw.attachedToAnchor, false);
assert.equal(pcall('attachToAnchor(Landroid/view/View;III)V', [anchor, 5, 6, 0x33]), undefined);
assert.equal(pcall('getAnchor()Landroid/view/View;'), anchor);
assert.equal(pw.anchorXoff, 5);
assert.equal(pw.anchorYoff, 6);
assert.equal(pw.attachedToAnchor, true);
assert.equal(pw.dropDown, true);
}

/* 51. Settings$Secure：静态按用户读写、tag 重置、公开设置与位置提供者 */
{
const SEC = 'Landroid/provider/Settings$Secure;';
const sstat = (key, args = []) => stat(SEC, key, args);
const setObject = () => ({ $peer: { setItems: [] } });

sstat('putStringForUser(Landroid/content/ContentResolver;Ljava/lang/String;Ljava/lang/String;I)Z', [null, 'secure_name', 'alice', 10]);
assert.equal(sstat('getStringForUser(Landroid/content/ContentResolver;Ljava/lang/String;I)Ljava/lang/String;', [null, 'secure_name', 10]), 'alice');
assert.equal(sstat('getStringForUser(Landroid/content/ContentResolver;Ljava/lang/String;I)Ljava/lang/String;', [null, 'secure_name', 0]), null);
sstat('putString(Landroid/content/ContentResolver;Ljava/lang/String;Ljava/lang/String;Z)Z', [null, 'base_secure', 'base']);
assert.equal(sstat('getStringForUser(Landroid/content/ContentResolver;Ljava/lang/String;I)Ljava/lang/String;', [null, 'base_secure', 0]), 'base');

sstat('putString(Landroid/content/ContentResolver;Ljava/lang/String;Ljava/lang/String;Ljava/lang/String;Z)Z', [null, 'tagged_key', 'tagged', 'prefs']);
assert.equal(sstat('getStringForUser(Landroid/content/ContentResolver;Ljava/lang/String;I)Ljava/lang/String;', [null, 'tagged_key', 0]), 'tagged');
sstat('resetToDefaults(Landroid/content/ContentResolver;Ljava/lang/String;)V', [null, 'prefs']);
assert.equal(sstat('getStringForUser(Landroid/content/ContentResolver;Ljava/lang/String;I)Ljava/lang/String;', [null, 'tagged_key', 0]), null);
sstat('putStringForUser(Landroid/content/ContentResolver;Ljava/lang/String;Ljava/lang/String;Ljava/lang/String;ZIZ)Z',
  [null, 'tagged_user', 'uv', 'prefs2', false, 12, false]);
assert.equal(sstat('getStringForUser(Landroid/content/ContentResolver;Ljava/lang/String;I)Ljava/lang/String;', [null, 'tagged_user', 12]), 'uv');
sstat('resetToDefaultsAsUser(Landroid/content/ContentResolver;Ljava/lang/String;II)V', [null, 'prefs2', 12]);
assert.equal(sstat('getStringForUser(Landroid/content/ContentResolver;Ljava/lang/String;I)Ljava/lang/String;', [null, 'tagged_user', 12]), null);

sstat('putIntForUser(Landroid/content/ContentResolver;Ljava/lang/String;II)Z', [null, 'secure_int', 9, 10]);
assert.equal(sstat('getIntForUser(Landroid/content/ContentResolver;Ljava/lang/String;II)I', [null, 'secure_int', 4, 10]), 9);
assert.equal(sstat('getIntForUser(Landroid/content/ContentResolver;Ljava/lang/String;II)I', [null, 'secure_int', 4, 0]), 4);
assert.equal(sstat('getIntForUser(Landroid/content/ContentResolver;Ljava/lang/String;I)I', [null, 'secure_int', 10]), 9);
sstat('putLongForUser(Landroid/content/ContentResolver;Ljava/lang/String;JI)Z', [null, 'secure_long', 9876543210n, 10]);
assert.equal(sstat('getLongForUser(Landroid/content/ContentResolver;Ljava/lang/String;JI)J', [null, 'secure_long', 1n, 10]), 9876543210n);
assert.equal(sstat('getLongForUser(Landroid/content/ContentResolver;Ljava/lang/String;JI)J', [null, 'missing_secure', 2n, 10]), 2n);
assert.equal(sstat('getLongForUser(Landroid/content/ContentResolver;Ljava/lang/String;I)J', [null, 'secure_long', 10]), 9876543210n);
sstat('putFloatForUser(Landroid/content/ContentResolver;Ljava/lang/String;FI)Z', [null, 'secure_float', 0.75, 10]);
assert.equal(sstat('getFloatForUser(Landroid/content/ContentResolver;Ljava/lang/String;FI)F', [null, 'secure_float', 0, 10]), 0.75);
assert.equal(sstat('getFloatForUser(Landroid/content/ContentResolver;Ljava/lang/String;FI)F', [null, 'secure_float', 1.5, 99]), 1.5);
assert.equal(sstat('getFloatForUser(Landroid/content/ContentResolver;Ljava/lang/String;I)F', [null, 'secure_float', 10]), 0.75);

const moved = setObject();
sstat('getMovedToGlobalSettings(Ljava/util/Set;)V', [moved]);
assert.equal(moved.$peer.setItems.includes('adb_enabled'), true);

sstat('putString(Landroid/content/ContentResolver;Ljava/lang/String;Ljava/lang/String;Z)Z', [null, 'mock_location', '0']);
const publicKeys = setObject();
const privateKeys = setObject();
const settingsMap = { $peer: { map: new Map() } };
sstat('getPublicSettings(Ljava/util/Set;Ljava/util/Set;Landroid/util/ArrayMap;)V', [publicKeys, privateKeys, settingsMap]);
assert.equal(publicKeys.$peer.setItems.includes('mock_location'), true);
assert.equal(privateKeys.$peer.setItems.includes('android_id'), true);
assert.equal(settingsMap.$peer.map.get('mock_location'), '0');
const cloneSet = setObject();
sstat('getCloneToManagedProfileSettings(Ljava/util/Set;)V', [cloneSet]);
assert.equal(cloneSet.$peer.setItems.includes('mock_location'), true);

assert.equal(sstat('isLocationProviderEnabled(Landroid/content/ContentResolver;Ljava/lang/String;)Z', [null, 'gps']), false);
sstat('setLocationProviderEnabled(Landroid/content/ContentResolver;Ljava/lang/String;Z)V', [null, 'gps', true]);
assert.equal(sstat('isLocationProviderEnabled(Landroid/content/ContentResolver;Ljava/lang/String;)Z', [null, 'gps']), true);
sstat('setLocationProviderEnabled(Landroid/content/ContentResolver;Ljava/lang/String;Z)V', [null, 'network', true]);
assert.equal(sstat('isLocationProviderEnabled(Landroid/content/ContentResolver;Ljava/lang/String;)Z', [null, 'network']), true);
sstat('setLocationProviderEnabled(Landroid/content/ContentResolver;Ljava/lang/String;Z)V', [null, 'gps', false]);
assert.equal(sstat('isLocationProviderEnabled(Landroid/content/ContentResolver;Ljava/lang/String;)Z', [null, 'gps']), false);
assert.equal(sstat('isLocationProviderEnabled(Landroid/content/ContentResolver;Ljava/lang/String;)Z', [null, 'network']), true);

sstat('clearProviderForTest()V', []);
assert.equal(sstat('getStringForUser(Landroid/content/ContentResolver;Ljava/lang/String;I)Ljava/lang/String;', [null, 'base_secure', 0]), null);
}

/* 52. Configuration：屏幕布局换算、限定符、diff、proto dump/read 与默认值 */
{
const CONF = 'Landroid/content/res/Configuration;';
const confCall = (key, self, args = []) => call(CONF, key, self, args);
const confStat = (key, args = []) => stat(CONF, key, args);

assert.equal(confStat('resetScreenLayout(I)I', [0x04]), 0x24);
assert.equal(confStat('resetScreenLayout(I)I', [0x22]), 0x22);
assert.equal(confStat('reduceScreenLayout(III)I', [0x10, 720, 1280]), 0x14);
assert.equal(confStat('reduceScreenLayout(III)I', [0x10, 320, 480]), 0x12);
assert.equal(confStat('configurationDiffToString(I)Ljava/lang/String;', [0x0004 | 0x0080]), 'locale orientation');
assert.equal(confStat('configurationDiffToString(I)Ljava/lang/String;', [0]), 'none');
assert.equal(confStat('uiModeToString(I)Ljava/lang/String;', [0x20]), 'night');
assert.equal(confStat('uiModeToString(I)Ljava/lang/String;', [0x11]), 'notnight');
const localeList = { $peer: { locales: [{ $peer: { language: 'en', region: 'US' } }] } };
assert.equal(confStat('localesToResourceQualifier(Landroid/os/LocaleList;)Ljava/lang/String;', [localeList]), 'b+en+US');

const cfg = { uiMode: 0x20, fontScale: 1, orientation: 1, screenWidthDp: 360, screenHeightDp: 640, densityDpi: 420, screenLayout: 0x02, colorMode: 0, seq: 1 };
cfg.locale = { $peer: { language: 'en', region: 'US' } };
assert.equal(confStat('resourceQualifierString(Landroid/content/res/Configuration;)Ljava/lang/String;', [cfg]),
  'en-rUS-w360dp-h640dp-port');
assert.equal(confStat('resourceQualifierString(Landroid/content/res/Configuration;Landroid/util/DisplayMetrics;)Ljava/lang/String;',
  [cfg, { $peer: { densityDpi: 420 } }]), 'en-rUS-w360dp-h640dp-port-420dpi');

const changed = { ...cfg, fontScale: 2, uiMode: 0x10 };
const delta = confStat('generateDelta(Landroid/content/res/Configuration;Landroid/content/res/Configuration;)Landroid/content/res/Configuration;', [cfg, changed]);
assert.equal(delta.fontScale, 2);
assert.equal(delta.uiMode, 0x10);
assert.equal(delta.orientation, undefined);

const parsed = { fontScale: 0, orientation: 0, screenWidthDp: 0, screenHeightDp: 0 };
confStat('readXmlAttrs(Lorg/xmlpull/v1/XmlPullParser;Landroid/content/res/Configuration;)V',
  [{ $peer: { attributes: { 'android:fontScale': '1.5', orientation: '2', screenWidthDp: '411' } } }, parsed]);
assert.equal(parsed.fontScale, 1.5);
assert.equal(parsed.orientation, 2);
assert.equal(parsed.screenWidthDp, 411);

const proto = { $peer: {} };
confCall('dumpDebug(Landroid/util/proto/ProtoOutputStream;J)V', cfg, [proto, 123n]);
assert.equal(proto.$peer.written.length, 1);
assert.equal(proto.$peer.written[0].fieldId, 123);
assert.equal(proto.$peer.written[0].config.fontScale, 1);
confCall('writeResConfigToProto(Landroid/util/proto/ProtoOutputStream;JLandroid/util/DisplayMetrics;)V',
  cfg, [proto, 124n, { $peer: { densityDpi: 420, widthPixels: 1080, heightPixels: 1920 } }]);
assert.equal(proto.$peer.written[1].metrics.densityDpi, 420);

const restored = { fontScale: 0, uiMode: 0 };
confCall('readFromProto(Landroid/util/proto/ProtoInputStream;J)V', restored, [{ $peer: proto.$peer }, 124n]);
assert.equal(restored.fontScale, 1);
assert.equal(restored.screenWidthDp, 360);

confCall('unset()V', cfg);
assert.equal(cfg.fontScale, 1);
assert.equal(cfg.uiMode, 0);
assert.equal(cfg.locale, null);
confCall('makeDefault()V', cfg);
assert.equal(cfg.uiMode, 0x10);
assert.equal(cfg.screenWidthDp, 360);
assert.equal(cfg.densityDpi, 420);

const target = {};
confCall('setTo(Landroid/content/res/Configuration;II)V', target, [{ $peer: { fontScale: 1.3, uiMode: 0x20 } }, 0, 0]);
assert.equal(target.fontScale, 1.3);
assert.equal(target.uiMode, 0x20);

const base = { fontScale: 1, mcc: 310, orientation: 1 };
assert.equal(confCall('diffPublicOnly(Landroid/content/res/Configuration;)I', base, [{ $peer: { fontScale: 2 } }]), 1);
assert.equal(confCall('diffPublicOnly(Landroid/content/res/Configuration;)I', base, [{ $peer: { mcc: 460 } }]), 0);
assert.equal(confCall('diff(Landroid/content/res/Configuration;ZZ)I', base, [{ $peer: { fontScale: 2, mcc: 460 } }, true, false]), 1);
assert.equal(confCall('diff(Landroid/content/res/Configuration;ZZ)I', base, [{ $peer: {} }, false, false]), 0);
assert.equal(confCall('diff(Landroid/content/res/Configuration;ZZ)I', base, [{ $peer: {} }, true, false]), 1);
assert.equal(confCall('isOtherSeqNewer(Landroid/content/res/Configuration;)Z', { seq: 1 }, [{ $peer: { seq: 2 } }]), 1);
assert.equal(confCall('isOtherSeqNewer(Landroid/content/res/Configuration;)Z', { seq: 2 }, [{ $peer: { seq: 1 } }]), 0);
assert.equal(confCall('isOtherSeqNewer(Landroid/content/res/Configuration;)Z', { seq: 1 }, [{ $peer: {} }]), 1);
assert.equal(confCall('clearLocales()V', cfg), undefined);
assert.equal(cfg.locale, null);
assert.equal(cfg.locales, null);
}

/* 53. ViewConfiguration：手势/工具提示/无障碍快捷键的时间与滑动常量 */
{
  const VC = 'Landroid/view/ViewConfiguration;';
  const vc = vm.instantiate(VC, []);
  assert.equal(peerCall(VC, 'getScaledMinScrollbarTouchTarget()I', vc), 48);
  assert.equal(peerCall(VC, 'getScaledDoubleTapTouchSlop()I', vc), 8);
  assert.equal(peerCall(VC, 'getScaledScrollFactor()I', vc), 1);
  assert.equal(peerCall(VC, 'getDeviceGlobalActionKeyTimeout()J', vc), 2000n);
  assert.equal(peerCall(VC, 'getScreenshotChordKeyTimeout()J', vc), 1000n);
  assert.equal(peerCall(VC, 'getAccessibilityShortcutKeyTimeout()J', vc), 3000n);
  assert.equal(peerCall(VC, 'getAccessibilityShortcutKeyTimeoutAfterConfirmation()J', vc), 1000n);
  assert.equal(peerCall(VC, 'isFadingMarqueeEnabled()Z', vc), true);
  assert.equal(peerCall(VC, 'getSmartSelectionInitializedTimeout()I', vc), 2000);
  assert.equal(peerCall(VC, 'getSmartSelectionInitializingTimeout()I', vc), 500);
  assert.equal(peerCall(VC, 'isFadingMarqueeEnabled()Z', { fadingMarqueeEnabled: false }), false);
  assert.equal(peerCall(VC, 'getScaledDoubleTapTouchSlop()I', { doubleTapTouchSlop: 12 }), 12);

  assert.equal(stat(VC, 'getDoubleTapMinTime()I'), 40);
  assert.equal(stat(VC, 'getHoverTapTimeout()I'), 150);
  assert.equal(stat(VC, 'getHoverTapSlop()I'), 20);
  assert.equal(stat(VC, 'getDoubleTapSlop()I'), 100);
  assert.equal(stat(VC, 'getSendRecurringAccessibilityEventsInterval()J'), 100n);
  assert.equal(stat(VC, 'getLongPressTooltipHideTimeout()I'), 1500);
  assert.equal(stat(VC, 'getHoverTooltipShowTimeout()I'), 500);
  assert.equal(stat(VC, 'getHoverTooltipHideTimeout()I'), 300);
  assert.equal(stat(VC, 'getHoverTooltipHideShortTimeout()I'), 5);
}

/* 54. ViewGroup：触摸分发顺序、坐标变换、可见矩形、临时视图与调试绘制 */
{
  const VG = 'Landroid/view/ViewGroup;';
  const VIEW = 'Landroid/view/View;';
  const group = vm.instantiate(VG, []);
  const host = group.$view;
  host.left = 0;
  host.top = 0;
  host.right = 200;
  host.bottom = 100;
  const vcall = (key, args = []) => peerCall(VG, key, group, args);

  const lowerObj = vm.instantiate(VIEW, []);
  const childObj = vm.instantiate(VIEW, []);
  const lower = lowerObj.$view;
  const child = childObj.$view;
  lower.left = 0;
  lower.top = 0;
  lower.right = 200;
  lower.bottom = 100;
  child.left = 10;
  child.top = 20;
  child.right = 60;
  child.bottom = 60;
  host.addView(lower);
  host.addView(child);

  // 后添加 / 高 z 的子视图排在触摸分发列表前面
  const dispatchList = vcall('buildTouchDispatchChildList()Ljava/util/ArrayList;');
  assert.equal(dispatchList.$peer.items.length, 2);
  assert.ok(dispatchList.$peer.items[0].$view === child);
  assert.ok(dispatchList.$peer.items[1].$view === lower);
  child.z = 4;
  const zList = vcall('buildTouchDispatchChildList()Ljava/util/ArrayList;');
  assert.ok(zList.$peer.items[0].$view === child);
  child.z = 0;

  // 坐标变换：叠加容器滚动，再减去子视图位置
  host.scrollX = 5;
  host.scrollY = 2;
  const point = vm.newArray('[F', 2, [30, 30]);
  vcall('transformPointToViewLocal([FLandroid/view/View;)V', [point, childObj]);
  assert.equal(point.$data[0], 25);
  assert.equal(point.$data[1], 12);

  const local = vm.instantiate('Landroid/graphics/PointF;', []);
  assert.equal(vcall('isTransformedTouchPointInView(FFLandroid/view/View;Landroid/graphics/PointF;)Z',
    [30, 30, childObj, local]), true);
  assert.equal(floatBitsToNumber(local.$peer.x), 25);
  assert.equal(floatBitsToNumber(local.$peer.y), 12);
  assert.equal(vcall('isTransformedTouchPointInView(FFLandroid/view/View;Landroid/graphics/PointF;)Z',
    [100, 90, childObj, local]), false);

  // 可见矩形：子视图的矩形换算到容器坐标后按容器边界裁剪
  const rect = vm.instantiate('Landroid/graphics/Rect;', []);
  rect.$peer.rect.left = 0;
  rect.$peer.rect.top = 0;
  rect.$peer.rect.right = 20;
  rect.$peer.rect.bottom = 20;
  const offset = vm.instantiate('Landroid/graphics/Point;', []);
  assert.equal(vcall('getChildVisibleRect(Landroid/view/View;Landroid/graphics/Rect;Landroid/graphics/Point;Z)Z',
    [childObj, rect, offset, false]), true);
  assert.equal(rect.$peer.rect.left, 5);
  assert.equal(rect.$peer.rect.top, 18);
  assert.equal(rect.$peer.rect.right, 25);
  assert.equal(rect.$peer.rect.bottom, 38);
  assert.equal(offset.$peer.x, 5);
  assert.equal(offset.$peer.y, 18);
  rect.$peer.rect.left = 0;
  rect.$peer.rect.top = 0;
  rect.$peer.rect.right = 400;
  rect.$peer.rect.bottom = 400;
  assert.equal(vcall('getChildVisibleRect(Landroid/view/View;Landroid/graphics/Rect;Landroid/graphics/Point;Z)Z',
    [childObj, rect, null, false]), true);
  assert.equal(rect.$peer.rect.right, 200);
  assert.equal(rect.$peer.rect.bottom, 100);

  // 临时视图：不进入常规子视图列表，但状态可查询、可移除
  const transientObj = vm.instantiate(VIEW, []);
  const transient = transientObj.$view;
  transient.left = 0;
  transient.top = 0;
  transient.right = 30;
  transient.bottom = 30;
  vcall('addTransientView(Landroid/view/View;I)V', [transientObj, 3]);
  assert.equal(vcall('getTransientViewCount()I'), 1);
  assert.equal(vcall('getTransientViewIndex(I)I', [0]), 3);
  assert.ok(vcall('getTransientView(I)Landroid/view/View;', [0]).$view === transient);
  assert.ok(host.transientViews[0] === transient);
  assert.ok(transient.parent === host);
  vcall('removeTransientView(Landroid/view/View;)V', [transientObj]);
  assert.equal(vcall('getTransientViewCount()I'), 0);
  assert.equal(transient.parent, null);
  assert.equal(vcall('getTransientViewIndex(I)I', [5]), -1);

  // 可见性变化清理焦点，无障碍事件只接受本组子视图
  host.focusedChild = child;
  vcall('onChildVisibilityChanged(Landroid/view/View;II)V', [childObj, 0, 8]);
  assert.equal(child.visibility, 8);
  assert.equal(host.focusedChild, null);
  child.visibility = 0;
  const event = { $peer: { eventType: 1 } };
  assert.equal(vcall('onRequestSendAccessibilityEventInternal(Landroid/view/View;Landroid/view/accessibility/AccessibilityEvent;)Z',
    [childObj, event]), true);
  assert.ok(group.$peer.lastAccessibilityEventChild === child);
  const foreignObj = vm.instantiate(VIEW, []);
  assert.equal(vcall('onRequestSendAccessibilityEventInternal(Landroid/view/View;Landroid/view/accessibility/AccessibilityEvent;)Z',
    [foreignObj, event]), false);

  // 内容捕获结构会遍历真实子树并打标
  child.$contentCaptureDispatched = false;
  vcall('dispatchProvideContentCaptureStructure()V');
  assert.equal(child.$contentCaptureDispatched, true);

  // 调试绘制：子视图边界与 margin 都落到画布上
  const drawn = [];
  const canvas = { drawRect: (...args) => drawn.push(args) };
  child.layoutParams = { leftMargin: 2, topMargin: 3, rightMargin: 4, bottomMargin: 5 };
  vcall('onDebugDraw(Landroid/graphics/Canvas;)V', [canvas]);
  assert.ok(drawn.length >= 2);
  drawn.length = 0;
  vcall('onDebugDrawMargins(Landroid/graphics/Canvas;Landroid/graphics/Paint;)V', [canvas, { color: 0xffff0000 }]);
  assert.equal(drawn.length, 1);
  assert.deepEqual(drawn[0].slice(0, 4), [8, 17, 64, 65]);
  child.layoutParams = null;

  // 上下文菜单坐标状态
  assert.equal(vcall('isShowingContextMenuWithCoords()Z'), false);
  assert.equal(vcall('showContextMenuForChild(Landroid/view/View;FF)Z', [childObj, 12, 34]), true);
  assert.equal(vcall('isShowingContextMenuWithCoords()Z'), true);
  assert.equal(group.$peer.contextMenuX, 12);
  assert.equal(vcall('showContextMenuForChild(Landroid/view/View;FF)Z', [foreignObj, 1, 2]), false);

  // LayoutParams 回调与布局过渡请求都写回宿主状态
  const params = {
    $peer: {},
    $fields: new Map([
      ['Landroid/view/ViewGroup$LayoutParams;->width:I', 100],
      ['Landroid/view/ViewGroup$LayoutParams;->height:I', 50],
    ]),
  };
  vcall('onSetLayoutParams(Landroid/view/View;Landroid/view/ViewGroup$LayoutParams;)V', [childObj, params]);
  assert.equal(child.layoutParams.width, 100);
  assert.equal(child.layoutParams.height, 50);
  const transition = { $peer: { started: 0, startTransition() { this.started += 1; } } };
  vcall('requestTransitionStart(Landroid/animation/LayoutTransition;)V', [transition]);
  assert.ok(host.$pendingLayoutTransition === transition);
  assert.equal(transition.$peer.started, 1);
  vcall('onDescendantUnbufferedRequested()V');
  assert.equal(host.$descendantUnbufferedRequested, true);

  // 不透明兄弟视图会遮挡下方子视图的触摸区域
  const siblingObj = vm.instantiate(VIEW, []);
  const sibling = siblingObj.$view;
  sibling.left = 0;
  sibling.top = 0;
  sibling.right = 200;
  sibling.bottom = 100;
  sibling.background = { alpha: 255, color: 0xff000000 };
  host.addView(sibling);
  const region = { $peer: {} };
  vcall('subtractObscuredTouchableRegion(Landroid/graphics/Region;Landroid/view/View;)V', [region, childObj]);
  assert.equal(region.$peer.obscured.length, 1);
  assert.deepEqual(region.$peer.obscured[0], { left: 5, top: 18, right: 55, bottom: 58 });

  host.scrollX = 0;
  host.scrollY = 0;
}

/* 55. DownloadManager：查询游标、删除/重启、已完成下载与网络配额 */
{
  const DM = 'Landroid/app/DownloadManager;';
  const dm = vm.allocateRawObject(DM);
  dm.$peer = { vm };
  const dcall = (key, args = []) => peerCall(DM, key, dm, args);
  const dstat = (key, args = []) => stat(DM, key, args);
  const longArray = (values) => vm.newArray('[J', values.length, values);

  dcall('<init>(Landroid/content/Context;)V', [null]);
  assert.ok(dm.$peer.$downloads instanceof Map);
  assert.equal(dcall('enqueue(Landroid/app/DownloadManager$Request;)J',
    [{ destination: '/sdcard/Download/a.bin', fileName: 'a.bin', mimeType: 'application/octet-stream' }]), 1001n);

  const cursor = dcall('query(Landroid/app/DownloadManager$Query;)Landroid/database/Cursor;', [{}]);
  assert.equal(cursor.$peer.count, 1);
  assert.equal(cursor.$peer.rows[0]._id, 1001);
  assert.equal(cursor.$peer.rows[0].title, 'a.bin');
  assert.equal(cursor.$peer.rows[0].status, 0);
  const projected = dcall('query(Landroid/app/DownloadManager$Query;[Ljava/lang/String;)Landroid/database/Cursor;',
    [{}, vm.newArray('[Ljava/lang/String;', 2, ['_id', 'title'])]);
  assert.deepEqual(projected.$peer.rows[0], [1001, 'a.bin']);
  assert.equal(dcall('query(Landroid/app/DownloadManager$Query;)Landroid/database/Cursor;',
    [{ $peer: { status: 8 } }]).$peer.count, 0);

  // 重启/强制下载写回状态
  dcall('restartDownload([J)V', [longArray([1001n])]);
  assert.equal(dm.$peer.$downloads.get(1001).status, 0);
  assert.ok(dm.$peer.$downloads.get(1001).restartedAt > 0);
  dcall('forceDownload([J)V', [longArray([1001n])]);
  assert.equal(dm.$peer.$downloads.get(1001).forced, true);
  assert.ok(dm.$peer.$downloads.get(1001).forcedAt > 0);

  // 删除行标记是幂等的，并会从查询结果里消失
  assert.equal(dcall('markRowDeleted([J)I', [longArray([1001n, 1002n])]), 2);
  assert.equal(dcall('markRowDeleted([J)I', [longArray([1002n])]), 0);
  assert.equal(dcall('query(Landroid/app/DownloadManager$Query;)Landroid/database/Cursor;', [{}]).$peer.count, 0);

  // 四个 addCompletedDownload 重载都登记真实已完成记录
  const uri1 = { $peer: { $value: 'content://media/external/file/7' } };
  const uri2 = { $peer: { $value: 'content://media/external/file/8' } };
  const completed7 = dcall('addCompletedDownload(Ljava/lang/String;Ljava/lang/String;ZLjava/lang/String;Ljava/lang/String;JZ)J',
    ['report.pdf', 'Annual report', true, 'application/pdf', '/sdcard/Download/report.pdf', 1234n, true]);
  assert.equal(completed7, 2000n);
  const entry = dm.$peer.$downloads.get(2000);
  assert.equal(entry.name, 'report.pdf');
  assert.equal(entry.description, 'Annual report');
  assert.equal(entry.size, 1234);
  assert.equal(entry.status, 8);
  assert.equal(entry.showNotification, true);
  assert.equal(dcall('addCompletedDownload(Ljava/lang/String;Ljava/lang/String;ZLjava/lang/String;Ljava/lang/String;JZZ)J',
    ['scan.txt', 'Scan', true, 'text/plain', '/sdcard/Download/scan.txt', 10n, false, true]), 2001n);
  assert.equal(dm.$peer.$downloads.get(2001).mediaScannable, true);
  const completed9 = dcall('addCompletedDownload(Ljava/lang/String;Ljava/lang/String;ZLjava/lang/String;Ljava/lang/String;JZLandroid/net/Uri;Landroid/net/Uri;)J',
    ['photo.jpg', 'Photo', true, 'image/jpeg', '/sdcard/Download/photo.jpg', 2048n, false, uri1, uri2]);
  assert.equal(completed9, 2002n);
  assert.ok(dm.$peer.$downloads.get(2002).contentUri === uri1);
  assert.equal(dcall('addCompletedDownload(Ljava/lang/String;Ljava/lang/String;ZLjava/lang/String;Ljava/lang/String;JZZLandroid/net/Uri;Landroid/net/Uri;)J',
    ['clip.mp4', 'Clip', true, 'video/mp4', '/sdcard/Download/clip.mp4', 4096n, true, false, uri1, uri2]), 2003n);
  assert.ok(dm.$peer.$downloads.get(2003).refererUri === uri2);

  // 下载 Uri 与重命名
  assert.equal(dcall('getDownloadUri(J)Landroid/net/Uri;', [2000n]).$peer.$scheme, 'file');
  assert.ok(dcall('getDownloadUri(J)Landroid/net/Uri;', [2000n]).$peer.$path.includes('report.pdf'));
  assert.ok(dcall('getDownloadUri(J)Landroid/net/Uri;', [2002n]) === uri1);
  assert.equal(dcall('rename(Landroid/content/Context;JLjava/lang/String;)Z', [null, 2000n, 'renamed.pdf']), true);
  assert.equal(dm.$peer.$downloads.get(2000).name, 'renamed.pdf');
  assert.equal(dcall('rename(Landroid/content/Context;JLjava/lang/String;)Z', [null, 9999n, 'x']), false);

  // MediaStore 删除回调同步清理下载表
  const deletedId = dcall('addCompletedDownload(Ljava/lang/String;Ljava/lang/String;ZLjava/lang/String;Ljava/lang/String;JZ)J',
    ['gone.bin', 'Gone', false, 'application/octet-stream', '/sdcard/Download/gone.bin', 1n, false]);
  dcall('onMediaStoreDownloadsDeleted(Landroid/util/LongSparseArray;)V',
    [{ $peer: { entries: [[Number(deletedId), null]] } }]);
  assert.equal(dm.$peer.$downloads.has(Number(deletedId)), false);
  assert.equal(dm.$peer.$mediaStoreDeletions, 1);

  dcall('setAccessAllDownloads(Z)V', [true]);
  dcall('setAccessFilename(Z)V', [true]);
  assert.equal(dm.$peer.$accessAllDownloads, true);
  assert.equal(dm.$peer.$accessFilename, true);

  assert.equal(dstat('getMaxBytesOverMobile(Landroid/content/Context;)Ljava/lang/Long;', [null]).$peer.value, 4 * 1024 * 1024 * 1024);
  assert.equal(dstat('getRecommendedMaxBytesOverMobile(Landroid/content/Context;)Ljava/lang/Long;', [null]).$peer.value, 2 * 1024 * 1024 * 1024);
  assert.equal(dstat('isActiveNetworkExpensive(Landroid/content/Context;)Z', [null]), false);
  assert.equal(dstat('getActiveNetworkWarningBytes(Landroid/content/Context;)J', [null]), 2n * 1024n * 1024n * 1024n);
}

/* 56. CameraManager：相机列表、并发配置、回调注册、打开设备与手电筒 */
{
  const CM = 'Landroid/hardware/camera2/CameraManager;';
  const cm = vm.allocateRawObject(CM);
  cm.$peer = { vm };
  const ccall = (key, args = []) => peerCall(CM, key, cm, args);
  const cstat = (key, args = []) => stat(CM, key, args);

  ccall('<init>(Landroid/content/Context;)V', [null]);
  assert.ok(cm.$peer.$cm);
  const ids = ccall('getCameraIdList()[Ljava/lang/String;');
  assert.deepEqual(Array.from(ids.$data), ['0', '1']);
  const noLazy = ccall('getCameraIdListNoLazy()[Ljava/lang/String;');
  assert.deepEqual(Array.from(noLazy.$data), ['0', '1']);

  const concurrent = ccall('getConcurrentCameraIds()Ljava/util/Set;');
  assert.equal(concurrent.$peer.items.length, 1);
  assert.deepEqual(concurrent.$peer.items[0].$peer.items, ['0', '1']);
  assert.equal(ccall('isConcurrentSessionConfigurationSupported(Ljava/util/Map;)Z',
    [{ $peer: { entries: [['0', {}], ['1', {}]] } }]), true);
  assert.equal(ccall('isConcurrentSessionConfigurationSupported(Ljava/util/Map;)Z',
    [{ $peer: { entries: [['0', {}], ['9', {}]] } }]), false);
  assert.equal(ccall('isConcurrentSessionConfigurationSupported(Ljava/util/Map;)Z', [{}]), false);

  // 可用性回调注册/注销
  const availability = { onCameraAvailable() {}, onCameraUnavailable() {} };
  ccall('registerAvailabilityCallback(Landroid/hardware/camera2/CameraManager$AvailabilityCallback;Landroid/os/Handler;)V',
    [availability, null]);
  assert.equal(cm.$peer.$cm.availabilityCallbacks.size, 1);
  ccall('unregisterAvailabilityCallback(Landroid/hardware/camera2/CameraManager$AvailabilityCallback;)V', [availability]);
  assert.equal(cm.$peer.$cm.availabilityCallbacks.size, 0);

  // 手电筒回调注册/注销与状态广播
  const torchEvents = [];
  const torch = {
    onTorchModeChanged(id, enabled) { torchEvents.push([id, enabled]); },
    onTorchModeUnavailable() {},
  };
  ccall('registerTorchCallback(Landroid/hardware/camera2/CameraManager$TorchCallback;Landroid/os/Handler;)V', [torch, null]);
  const torch2 = { onTorchModeChanged() {}, onTorchModeUnavailable() {} };
  ccall('registerTorchCallback(Ljava/util/concurrent/Executor;Landroid/hardware/camera2/CameraManager$TorchCallback;)V', [null, torch2]);
  assert.equal(cm.$peer.$cm.torchCallbacks.size, 2);
  ccall('setTorchMode(Ljava/lang/String;Z)V', ['0', true]);
  assert.deepEqual(torchEvents, [['0', true]]);
  assert.equal(cm.$peer.$cm.torchStates.get('0').enabled, true);
  assert.equal(cm.$peer.$lastTorchCameraId, '0');
  ccall('unregisterTorchCallback(Landroid/hardware/camera2/CameraManager$TorchCallback;)V', [torch]);
  assert.equal(cm.$peer.$cm.torchCallbacks.size, 1);

  // 扩展能力只接受已存在的 camera id
  const extension = ccall('getCameraExtensionCharacteristics(Ljava/lang/String;)Landroid/hardware/camera2/CameraExtensionCharacteristics;', ['0']);
  assert.equal(extension.$peer.id, '0');
  assert.deepEqual(extension.$peer.extensions, [0, 1, 2]);
  assert.throws(() => ccall('getCameraExtensionCharacteristics(Ljava/lang/String;)Landroid/hardware/camera2/CameraExtensionCharacteristics;', ['9']));

  // 打开设备：合法 id 走 onOpened，非法 id 走 onError
  const opened = [];
  const errors = [];
  const stateCallback = {
    onOpened(device) { opened.push(device); },
    onError(device, code) { errors.push([device, code]); },
    onDisconnected() {},
    onClosed() {},
  };
  ccall('openCamera(Ljava/lang/String;Landroid/hardware/camera2/CameraDevice$StateCallback;Landroid/os/Handler;)V', ['0', stateCallback, null]);
  assert.equal(opened.length, 1);
  assert.equal(opened[0].$peer.id, '0');
  assert.equal(opened[0].$peer.sessionId, 1);
  assert.equal(cm.$peer.$cm.openDevices.size, 1);
  ccall('openCamera(Ljava/lang/String;Ljava/util/concurrent/Executor;Landroid/hardware/camera2/CameraDevice$StateCallback;)V', ['1', null, stateCallback]);
  assert.equal(opened[1].$peer.id, '1');
  ccall('openCamera(Ljava/lang/String;ILjava/util/concurrent/Executor;Landroid/hardware/camera2/CameraDevice$StateCallback;)V', ['0', 10, null, stateCallback]);
  assert.equal(opened[2].$peer.uid, 10);
  ccall('openCameraForUid(Ljava/lang/String;Landroid/hardware/camera2/CameraDevice$StateCallback;Ljava/util/concurrent/Executor;I)V', ['0', stateCallback, null, 11]);
  assert.equal(opened[3].$peer.uid, 11);
  ccall('openCameraForUid(Ljava/lang/String;Landroid/hardware/camera2/CameraDevice$StateCallback;Ljava/util/concurrent/Executor;II)V', ['0', stateCallback, null, 12, 13]);
  assert.equal(opened[4].$peer.uid, 12);
  assert.equal(cm.$peer.$cm.openDevices.size, 5);
  ccall('openCamera(Ljava/lang/String;Landroid/hardware/camera2/CameraDevice$StateCallback;Landroid/os/Handler;)V', ['9', stateCallback, null]);
  assert.equal(errors.length, 1);
  assert.equal(errors[0][1], 2);

  // 注入会话
  const injections = { started: [], succeeded: 0, errors: [] };
  const injectionCallback = {
    onInjectionStarted(sessionId) { injections.started.push(sessionId); },
    onInjectionSucceeded() { injections.succeeded += 1; },
    onInjectionError(code) { injections.errors.push(code); },
  };
  ccall('injectCamera(Ljava/lang/String;Ljava/lang/String;Ljava/lang/String;Ljava/util/concurrent/Executor;Landroid/hardware/camera2/CameraInjectionSession$InjectionStatusCallback;)V',
    ['0', 'com.example', 'internal-0', null, injectionCallback]);
  assert.equal(injections.started.length, 1);
  assert.equal(injections.succeeded, 1);
  assert.equal(cm.$peer.$cm.injected.get('0').packageName, 'com.example');
  assert.equal(cm.$peer.$lastInjectedCameraId, '0');
  ccall('injectCamera(Ljava/lang/String;Ljava/lang/String;Ljava/lang/String;Ljava/util/concurrent/Executor;Landroid/hardware/camera2/CameraInjectionSession$InjectionStatusCallback;)V',
    ['9', 'com.example', 'internal-9', null, injectionCallback]);
  assert.deepEqual(injections.errors, [3]);

  // 静态工具
  assert.equal(cstat('isHiddenPhysicalCamera(Ljava/lang/String;)Z', ['0']), false);
  assert.equal(cstat('isHiddenPhysicalCamera(Ljava/lang/String;)Z', ['2']), true);
  assert.throws(() => cstat('throwAsPublicException(Ljava/lang/Throwable;)V', [{ $peer: { message: 'camera failed' } }]),
    /camera failed/);
}

/* 57. SensorManager：列表、监听注册/刷写、直连通道、动态回调、触发与数据注入 */
{
  const SM = 'Landroid/hardware/SensorManager;';
  const sm = vm.allocateRawObject(SM);
  sm.$peer = { vm };
  const scall = (key, args = []) => peerCall(SM, key, sm, args);

  // 列表：全部 / 按类型过滤 / 动态列表为空
  const all = scall('getSensorList(I)Ljava/util/List;', [-1]);
  assert.equal(all.$data.length, 6);
  assert.equal(scall('getFullSensorList()Ljava/util/List;').$data.length, 6);
  assert.equal(scall('getSensorList(I)Ljava/util/List;', [1]).$data.length, 1);
  assert.equal(scall('getSensorList(I)Ljava/util/List;', [99]).$data.length, 0);
  assert.equal(scall('getDynamicSensorList(I)Ljava/util/List;', [-1]).$data.length, 0);
  assert.equal(scall('getFullDynamicSensorList()Ljava/util/List;').$data.length, 0);
  const accel = scall('getDefaultSensor(I)Landroid/hardware/Sensor;', [1]);
  assert.equal(accel.type, 1);
  assert.equal(scall('getSensors()I'), 6);

  // 监听注册：采样周期、批处理延迟与注销
  const events = [];
  const listener = {
    onSensorChanged(event) { events.push(event); },
    onAccuracyChanged(sensor, accuracy) { events.push([sensor.type, accuracy]); },
    onFlushCompleted() {},
  };
  assert.equal(scall('registerListenerImpl(Landroid/hardware/SensorEventListener;Landroid/hardware/Sensor;ILandroid/os/Handler;II)Z',
    [listener, accel, 1000000, null, 500000, 0]), true);
  assert.equal(sm.$peer.$sensorManagerState.registrations.length, 1);
  assert.equal(sm.$peer.$sensorManagerState.registrations[0].delayUs, 1000000);
  assert.equal(sm.$peer.$sensorManagerState.registrations[0].maxBatchReportLatencyUs, 500000);
  assert.equal(sm.$peer.$lastRegisteredSensor.type, 1);
  assert.deepEqual(events, [[1, 3]]);
  assert.equal(scall('flushImpl(Landroid/hardware/SensorEventListener;)Z', [listener]), true);
  assert.equal(scall('flushImpl(Landroid/hardware/SensorEventListener;)Z', [null]), false);
  assert.equal(sm.$peer.$sensorFlushCount, 1);
  scall('unregisterListenerImpl(Landroid/hardware/SensorEventListener;Landroid/hardware/Sensor;)V', [listener, accel]);
  assert.equal(sm.$peer.$sensorManagerState.registrations.length, 0);
  assert.equal(scall('flushImpl(Landroid/hardware/SensorEventListener;)Z', [listener]), false);

  // 公开注册重载仍走同一状态
  assert.equal(scall('registerListener(Landroid/hardware/SensorEventListener;Landroid/hardware/Sensor;IILandroid/os/Handler;)Z',
    [listener, accel, 200000, 100000, null]), true);
  assert.equal(sm.$peer.$sensorManagerState.registrations[0].maxBatchReportLatencyUs, 100000);
  scall('unregisterListener(Landroid/hardware/SensorEventListener;)V', [listener]);
  assert.equal(sm.$peer.$sensorManagerState.registrations.length, 0);

  // 直连通道：创建、配置、销毁与参数校验
  const memoryFile = { $peer: { size: 4096 } };
  const channel = scall('createDirectChannel(Landroid/os/MemoryFile;)Landroid/hardware/SensorDirectChannel;', [memoryFile]);
  assert.equal(channel.$peer.id, 1);
  assert.equal(channel.$peer.kind, 1);
  assert.equal(channel.$peer.size, 4096);
  assert.equal(scall('createDirectChannelImpl(Landroid/os/MemoryFile;Landroid/hardware/HardwareBuffer;)Landroid/hardware/SensorDirectChannel;', [null, null]), null);
  const channelImpl = scall('createDirectChannelImpl(Landroid/os/MemoryFile;Landroid/hardware/HardwareBuffer;)Landroid/hardware/SensorDirectChannel;',
    [null, { $peer: { size: 8192 } }]);
  assert.equal(channelImpl.$peer.id, 2);
  assert.equal(channelImpl.$peer.kind, 2);
  assert.equal(scall('configureDirectChannelImpl(Landroid/hardware/SensorDirectChannel;Landroid/hardware/Sensor;I)I', [channel, accel, 2]), 0);
  assert.equal(channel.$peer.sensor.type, 1);
  assert.equal(channel.$peer.rate, 2);
  assert.equal(scall('configureDirectChannelImpl(Landroid/hardware/SensorDirectChannel;Landroid/hardware/Sensor;I)I', [channel, accel, 9]), -3);
  assert.equal(scall('configureDirectChannelImpl(Landroid/hardware/SensorDirectChannel;Landroid/hardware/Sensor;I)I',
    [channel, { type: 99 }, 1]), -1);
  scall('destroyDirectChannelImpl(Landroid/hardware/SensorDirectChannel;)V', [channel]);
  assert.equal(channel.$peer.open, false);
  assert.equal(sm.$peer.$sensorManagerState.directChannels.size, 1);
  assert.equal(sm.$peer.$lastDestroyedChannelId, 1);

  // 动态传感器回调
  const dynamic = { onDynamicSensorConnected() {}, onDynamicSensorDisconnected() {} };
  scall('registerDynamicSensorCallbackImpl(Landroid/hardware/SensorManager$DynamicSensorCallback;Landroid/os/Handler;)V', [dynamic, null]);
  assert.equal(sm.$peer.$sensorManagerState.dynamicCallbacks.length, 1);
  assert.equal(scall('isDynamicSensorDiscoverySupported()Z'), false);
  scall('unregisterDynamicSensorCallbackImpl(Landroid/hardware/SensorManager$DynamicSensorCallback;)V', [dynamic]);
  assert.equal(sm.$peer.$sensorManagerState.dynamicCallbacks.length, 0);

  // 触发传感器：请求、取消与参数校验
  const triggers = [];
  const triggerListener = { onTrigger(event) { triggers.push(event); } };
  assert.equal(scall('requestTriggerSensorImpl(Landroid/hardware/TriggerEventListener;Landroid/hardware/Sensor;)Z', [triggerListener, accel]), true);
  assert.equal(sm.$peer.$sensorManagerState.triggerRequests.length, 1);
  assert.equal(sm.$peer.$lastTriggerSensor.type, 1);
  assert.equal(scall('requestTriggerSensorImpl(Landroid/hardware/TriggerEventListener;Landroid/hardware/Sensor;)Z',
    [triggerListener, { type: 99 }]), false);
  assert.equal(scall('cancelTriggerSensorImpl(Landroid/hardware/TriggerEventListener;Landroid/hardware/Sensor;Z)Z', [triggerListener, accel, true]), true);
  assert.equal(sm.$peer.$sensorManagerState.triggerRequests.length, 0);
  assert.equal(sm.$peer.$lastCancelTrigger.disable, true);
  assert.equal(scall('cancelTriggerSensorImpl(Landroid/hardware/TriggerEventListener;Landroid/hardware/Sensor;Z)Z', [triggerListener, accel, false]), false);

  // 数据注入：未开启时失败，开启后向匹配监听派发真实事件
  const injected = [];
  const injectionListener = { onSensorChanged(event) { injected.push(event); } };
  assert.equal(scall('injectSensorDataImpl(Landroid/hardware/Sensor;[FIJ)Z', [accel, [1, 2, 3], 2, 123n]), false);
  assert.equal(scall('injectSensorData(Landroid/hardware/Sensor;[FIJ)Z', [accel, [1, 2, 3], 2, 123n]), false);
  assert.equal(scall('initDataInjectionImpl(Z)Z', [true]), true);
  assert.equal(sm.$peer.$sensorManagerState.dataInjectionEnabled, true);
  scall('registerListener(Landroid/hardware/SensorEventListener;Landroid/hardware/Sensor;I)Z', [injectionListener, accel, 200000]);
  assert.equal(scall('injectSensorDataImpl(Landroid/hardware/Sensor;[FIJ)Z', [accel, [1.5, 2.5, 3.5], 2, 456n]), true);
  assert.equal(injected.length, 1);
  assert.deepEqual(Array.from(injected[0].values.$data), [1.5, 2.5, 3.5]);
  assert.equal(injected[0].accuracy, 2);
  assert.equal(injected[0].timestamp, 456n);
  assert.equal(injected[0].sensor.type, 1);
  assert.deepEqual(sm.$peer.$sensorManagerState.lastInjection.values, [1.5, 2.5, 3.5]);
  assert.equal(sm.$peer.$sensorManagerState.lastInjection.delivered, 1);
  assert.equal(scall('initDataInjection(Z)Z', [false]), false);
  assert.equal(sm.$peer.$sensorManagerState.dataInjectionEnabled, false);
  scall('unregisterListener(Landroid/hardware/SensorEventListener;)V', [injectionListener]);

  // 操作参数
  assert.equal(scall('setOperationParameter(Landroid/hardware/SensorAdditionalInfo;)Z', [null]), false);
  const additional = { $peer: { type: 1 } };
  assert.equal(scall('setOperationParameterImpl(Landroid/hardware/SensorAdditionalInfo;)Z', [additional]), true);
  assert.equal(sm.$peer.$sensorManagerState.operationParameters.length, 1);
  assert.equal(sm.$peer.$lastOperationParameter, additional);
}

/* 58. Rect：拷贝构造、精确中心、inset、包含/相交、分割、缩放与 proto 往返 */
{
  const R = 'Landroid/graphics/Rect;';
  const rect = (l, t, r, b) => vm.instantiate(R, [l, t, r, b]);
  const rcall = (key, self, args = []) => peerCall(R, key, self, args);
  const rstat = (key, args = []) => stat(R, key, args);
  const rb = (target) => ({
    left: target.$peer.rect.left,
    top: target.$peer.rect.top,
    right: target.$peer.rect.right,
    bottom: target.$peer.rect.bottom,
  });

  const base = rect(1, 2, 9, 10);
  const copied = vm.instantiate(R, [base]);
  assert.deepEqual(rb(copied), { left: 1, top: 2, right: 9, bottom: 10 });
  const fromInsets = vm.instantiate(R, [vm.instantiate('Landroid/graphics/Insets;', [3, 4, 5, 6])]);
  assert.deepEqual(rb(fromInsets), { left: 3, top: 4, right: 5, bottom: 6 });
  const emptyCopy = vm.allocateRawObject(R);
  emptyCopy.$peer = { vm };
  rcall('<init>(Landroid/graphics/Rect;)V', emptyCopy, [null]);
  assert.deepEqual(rb(emptyCopy), { left: 0, top: 0, right: 0, bottom: 0 });

  assert.equal(rcall('exactCenterX()F', base), 5);
  assert.equal(rcall('exactCenterY()F', base), 6);
  const odd = rect(1, 2, 4, 7);
  assert.equal(rcall('exactCenterX()F', odd), 2.5);
  assert.equal(rcall('exactCenterY()F', odd), 4.5);

  // copyOrNull 与静态相交判断
  const copiedNull = rstat('copyOrNull(Landroid/graphics/Rect;)Landroid/graphics/Rect;', [base]);
  assert.deepEqual(rb(copiedNull), { left: 1, top: 2, right: 9, bottom: 10 });
  assert.equal(rstat('copyOrNull(Landroid/graphics/Rect;)Landroid/graphics/Rect;', [null]), null);
  assert.equal(rstat('intersects(Landroid/graphics/Rect;Landroid/graphics/Rect;)Z', [base, rect(8, 9, 20, 20)]), true);
  assert.equal(rstat('intersects(Landroid/graphics/Rect;Landroid/graphics/Rect;)Z', [base, rect(9, 10, 20, 20)]), false);
  assert.equal(rstat('intersects(Landroid/graphics/Rect;Landroid/graphics/Rect;)Z', [base, null]), false);

  // inset(Rect) / inset(Insets)
  const insetRect = rect(1, 2, 9, 10);
  rcall('inset(Landroid/graphics/Rect;)V', insetRect, [rect(1, 1, 2, 2)]);
  assert.deepEqual(rb(insetRect), { left: 2, top: 3, right: 7, bottom: 8 });
  const insetInsets = rect(1, 2, 9, 10);
  rcall('inset(Landroid/graphics/Insets;)V', insetInsets, [vm.instantiate('Landroid/graphics/Insets;', [1, 2, 3, 4])]);
  assert.deepEqual(rb(insetInsets), { left: 2, top: 4, right: 6, bottom: 6 });

  // contains 严格包含 / intersectUnchecked / union 点扩展
  assert.equal(rcall('contains(Landroid/graphics/Rect;)Z', base, [rect(2, 3, 8, 9)]), true);
  assert.equal(rcall('contains(Landroid/graphics/Rect;)Z', base, [rect(1, 3, 8, 9)]), false);
  assert.equal(rcall('contains(Landroid/graphics/Rect;)Z', base, [null]), false);
  const unchecked = rect(1, 2, 9, 10);
  rcall('intersectUnchecked(Landroid/graphics/Rect;)V', unchecked, [rect(3, 4, 20, 20)]);
  assert.deepEqual(rb(unchecked), { left: 3, top: 4, right: 9, bottom: 10 });
  const unioned = rect(1, 2, 9, 10);
  rcall('union(II)V', unioned, [-3, 12]);
  assert.deepEqual(rb(unioned), { left: -3, top: 2, right: 9, bottom: 12 });

  // splitVertically / splitHorizontally / scale
  const source = rect(0, 0, 10, 8);
  const vertical = vm.newArray('[Landroid/graphics/Rect;', 2, [rect(0, 0, 0, 0), rect(0, 0, 0, 0)]);
  rcall('splitVertically([Landroid/graphics/Rect;)V', source, [vertical]);
  assert.deepEqual(rb(vertical.$data[0]), { left: 0, top: 0, right: 5, bottom: 8 });
  assert.deepEqual(rb(vertical.$data[1]), { left: 5, top: 0, right: 10, bottom: 8 });
  const horizontal = vm.newArray('[Landroid/graphics/Rect;', 2, [rect(0, 0, 0, 0), rect(0, 0, 0, 0)]);
  rcall('splitHorizontally([Landroid/graphics/Rect;)V', source, [horizontal]);
  assert.deepEqual(rb(horizontal.$data[0]), { left: 0, top: 0, right: 10, bottom: 4 });
  assert.deepEqual(rb(horizontal.$data[1]), { left: 0, top: 4, right: 10, bottom: 8 });
  const scaled = rect(1, 2, 9, 10);
  rcall('scale(F)V', scaled, [0.5]);
  assert.deepEqual(rb(scaled), { left: 0, top: 1, right: 4, bottom: 5 });
  rcall('scale(F)V', scaled, [1]);
  assert.deepEqual(rb(scaled), { left: 0, top: 1, right: 4, bottom: 5 });

  // toShortString / printShortString
  assert.equal(rcall('toShortString()Ljava/lang/String;', base), '[1,2][9,10]');
  const builder = vm.instantiate('Ljava/lang/StringBuilder;', []);
  builder.$peer.parts.push('stale');
  assert.equal(rcall('toShortString(Ljava/lang/StringBuilder;)Ljava/lang/String;', base, [builder]), '[1,2][9,10]');
  assert.deepEqual(builder.$peer.parts, ['[1,2][9,10]']);
  const stringWriter = vm.instantiate('Ljava/io/StringWriter;', []);
  const printWriter = vm.allocateRawObject('Ljava/io/PrintWriter;');
  printWriter.$peer = { vm, writer: stringWriter.$peer, autoFlush: false };
  rcall('printShortString(Ljava/io/PrintWriter;)V', base, [printWriter]);
  assert.equal(stringWriter.$peer.buffer, '[1,2][9,10]');

  // dumpDebug / readFromProto 往返
  const proto = { $peer: {} };
  rcall('dumpDebug(Landroid/util/proto/ProtoOutputStream;J)V', base, [proto, 7n]);
  assert.deepEqual(proto.$peer.written[0], {
    fieldId: 7,
    rect: { left: 1, top: 2, right: 9, bottom: 10 },
  });
  const restored = rect(0, 0, 0, 0);
  rcall('readFromProto(Landroid/util/proto/ProtoInputStream;J)V', restored, [proto, 7n]);
  assert.deepEqual(rb(restored), { left: 1, top: 2, right: 9, bottom: 10 });
  const untouched = rect(4, 4, 4, 4);
  rcall('readFromProto(Landroid/util/proto/ProtoInputStream;J)V', untouched, [proto, 8n]);
  assert.deepEqual(rb(untouched), { left: 4, top: 4, right: 4, bottom: 4 });
}

/* 59. WindowManager：窗口度量、显示策略、模糊监听、键盘快捷键与转场名 */
{
  const WM = 'Landroid/view/WindowManager;';
  const METRICS = 'Landroid/view/WindowMetrics;';
  const wm = { $descriptor: WM };
  const wcall = (key, args = []) => peerCall(WM, key, wm, args);
  const wstat = (key, args = []) => stat(WM, key, args);

  const current = wcall('getCurrentWindowMetrics()Landroid/view/WindowMetrics;');
  assert.ok(current);
  const currentBounds = peerCall(METRICS, 'getBounds()Landroid/graphics/Rect;', current);
  assert.equal(currentBounds.$peer.rect.width(), 360);
  assert.equal(currentBounds.$peer.rect.height(), 720);
  assert.equal(wm.$windowManager.lastMetrics, current);
  const maximum = wcall('getMaximumWindowMetrics()Landroid/view/WindowMetrics;');
  assert.equal(peerCall(METRICS, 'getBounds()Landroid/graphics/Rect;', maximum).$peer.rect.width(), 360);
  assert.equal(maximum.$peer.bounds, peerCall(METRICS, 'getBounds()Landroid/graphics/Rect;', maximum));

  // removeViewImmediate 落到根视图并记录
  const removed = [];
  const root = { removeView(view) { removed.push(view); } };
  wm.view = root;
  const child = { $view: { tag: 'child' } };
  wcall('removeViewImmediate(Landroid/view/View;)V', [child]);
  assert.deepEqual(removed, [child.$view]);
  assert.equal(wm.$windowManager.lastRemovedView, child.$view);
  wcall('removeViewImmediate(Landroid/view/View;)V', [null]);
  assert.equal(wm.$windowManager.lastRemovedView, null);

  // 键盘快捷键请求
  const shortcuts = [];
  const receiver = { onKeyboardShortcutsReceived(list) { shortcuts.push(list); } };
  wcall('requestAppKeyboardShortcuts(Landroid/view/WindowManager$KeyboardShortcutsReceiver;I)V', [receiver, 2]);
  assert.equal(wm.$windowManager.shortcutsReceiver, receiver);
  assert.equal(wm.$windowManager.shortcutsCategory, 2);
  assert.equal(shortcuts.length, 1);
  assert.deepEqual(shortcuts[0].$data, []);
  wcall('requestAppKeyboardShortcuts(Landroid/view/WindowManager$KeyboardShortcutsReceiver;I)V', [null, 3]);
  assert.equal(wm.$windowManager.shortcutsReceiver, null);

  // 输入法触摸区域
  const imeRegion = wcall('getCurrentImeTouchRegion()Landroid/graphics/Region;');
  assert.equal(imeRegion.$peer.empty, true);
  assert.equal(imeRegion.$peer.bounds.$peer.rect.width(), 0);
  assert.equal(wm.$windowManager.imeTouchRegion, imeRegion);

  // 显示策略
  wcall('setShouldShowWithInsecureKeyguard(IZ)V', [0, true]);
  assert.equal(wm.$windowManager.insecureKeyguard.get(0), true);
  wcall('setShouldShowSystemDecors(IZ)V', [0, false]);
  assert.equal(wcall('shouldShowSystemDecors(I)Z', [0]), false);
  assert.equal(wcall('shouldShowSystemDecors(I)Z', [9]), true);
  wcall('setDisplayImePolicy(II)V', [0, 1]);
  assert.equal(wcall('getDisplayImePolicy(I)I', [0]), 1);
  assert.equal(wcall('getDisplayImePolicy(I)I', [9]), 0);

  // 跨窗口模糊监听
  assert.equal(wcall('isCrossWindowBlurEnabled()Z'), false);
  const blurEvents = [];
  const blurConsumer = { accept(enabled) { blurEvents.push(enabled); } };
  wcall('addCrossWindowBlurEnabledListener(Ljava/util/function/Consumer;)V', [blurConsumer]);
  assert.deepEqual(blurEvents, [false]);
  const blurConsumer2 = { accept() {} };
  wcall('addCrossWindowBlurEnabledListener(Ljava/util/concurrent/Executor;Ljava/util/function/Consumer;)V', [null, blurConsumer2]);
  assert.equal(wm.$windowManager.crossWindowBlurListeners.length, 2);
  wcall('removeCrossWindowBlurEnabledListener(Ljava/util/function/Consumer;)V', [blurConsumer]);
  assert.equal(wm.$windowManager.crossWindowBlurListeners.length, 1);

  // 锁定、任务快照与静态转场名
  const token = { $descriptor: 'Landroid/os/IBinder;' };
  wcall('holdLock(Landroid/os/IBinder;I)V', [token, 500]);
  assert.equal(wm.$windowManager.heldLocks.length, 1);
  assert.equal(wm.$windowManager.heldLocks[0].timeout, 500);
  assert.equal(wcall('isTaskSnapshotSupported()Z'), true);
  assert.equal(wstat('transitTypeToString(I)Ljava/lang/String;', [6]), 'TRANSIT_ACTIVITY_OPEN');
  assert.equal(wstat('transitTypeToString(I)Ljava/lang/String;', [-1]), 'TRANSIT_UNSET');
  assert.equal(wstat('transitTypeToString(I)Ljava/lang/String;', [999]), 'TRANSIT_UNKNOWN');

  // WindowMetrics 构造器
  const rect = vm.instantiate('Landroid/graphics/Rect;', [1, 2, 3, 4]);
  const metrics = vm.allocateRawObject(METRICS);
  metrics.$peer = { vm };
  peerCall(METRICS, '<init>(Landroid/graphics/Rect;Landroid/view/WindowInsets;)V', metrics, [rect, null]);
  assert.equal(peerCall(METRICS, 'getBounds()Landroid/graphics/Rect;', metrics), rect);
  assert.equal(peerCall(METRICS, 'getWindowInsets()Landroid/view/WindowInsets;', metrics), null);
}

/* 60. Typeface：系统字体表、资源/文件/资产构造、变体轴与序列化 */
{
  const TF = 'Landroid/graphics/Typeface;';
  const tstat = (key, args = []) => stat(TF, key, args);
  const tcall = (key, self, args = []) => call(TF, key, self, args);

  tstat('destroySystemFontMap()V');
  assert.equal(tstat('getSystemFontMapSharedMemory()Landroid/os/SharedMemory;'), null);

  const fontMap = tstat('getSystemFontMap()Ljava/util/Map;');
  assert.equal(fontMap.$peer.map.size, 4);
  assert.equal(fontMap.$peer.map.get('sans-serif').style, 0);
  assert.equal(fontMap.$peer.map.get('sans-serif-bold').style, 1);
  assert.equal(fontMap.$peer.map.get('monospace').family, 'monospace');

  // 资产/文件/cache 查找
  const assetTypeface = tstat('createFromAsset(Landroid/content/res/AssetManager;Ljava/lang/String;)Landroid/graphics/Typeface;',
    [null, 'fonts/custom.ttf']);
  assert.equal(assetTypeface.assetPath, 'fonts/custom.ttf');
  assert.equal(tstat('createFromAsset(Landroid/content/res/AssetManager;Ljava/lang/String;)Landroid/graphics/Typeface;',
    [null, 'fonts/custom.ttf']), assetTypeface);
  assert.equal(tstat('findFromCache(Landroid/content/res/AssetManager;Ljava/lang/String;)Landroid/graphics/Typeface;',
    [null, 'fonts/custom.ttf']), assetTypeface);
  assert.equal(tstat('findFromCache(Landroid/content/res/AssetManager;Ljava/lang/String;)Landroid/graphics/Typeface;',
    [null, 'fonts/missing.ttf']), null);
  assert.equal(tstat('createFromAsset(Landroid/content/res/AssetManager;Ljava/lang/String;)Landroid/graphics/Typeface;',
    [null, '']), null);

  const fileTypeface = tstat('createFromFile(Ljava/lang/String;)Landroid/graphics/Typeface;', ['/data/fonts/a.ttf']);
  assert.equal(fileTypeface.filePath, '/data/fonts/a.ttf');
  assert.equal(tstat('createFromFile(Ljava/lang/String;)Landroid/graphics/Typeface;', ['/data/fonts/a.ttf']), fileTypeface);
  assert.equal(tstat('createFromFile(Ljava/lang/String;)Landroid/graphics/Typeface;', ['']), null);
  const fileObject = { $peer: { path: '/data/fonts/b.ttf' } };
  assert.equal(tstat('createFromFile(Ljava/io/File;)Landroid/graphics/Typeface;', [fileObject]).filePath, '/data/fonts/b.ttf');
  assert.equal(tstat('createFromFile(Ljava/io/File;)Landroid/graphics/Typeface;', [null]), null);

  const resourceTypeface = tstat('createFromResources(Landroid/content/res/FontResourcesParser$FamilyResourceEntry;Landroid/content/res/AssetManager;Ljava/lang/String;)Landroid/graphics/Typeface;',
    [{ familyName: 'Roboto' }, null, 'res-1']);
  assert.equal(resourceTypeface.family, 'Roboto');
  assert.equal(resourceTypeface.cacheKey, 'res-1');
  assert.equal(tstat('findFromCache(Landroid/content/res/AssetManager;Ljava/lang/String;)Landroid/graphics/Typeface;',
    [null, 'res-1']), resourceTypeface);

  // 可变字体轴
  const base = tstat('defaultFromStyle(I)Landroid/graphics/Typeface;', [1]);
  const variations = vm.allocateRawObject('Ljava/util/ArrayList;');
  const axes = [{ axis: 0x77676874, value: 700 }];
  variations.$data = axes;
  const varied = tstat('createFromTypefaceWithVariation(Landroid/graphics/Typeface;Ljava/util/List;)Landroid/graphics/Typeface;',
    [base, variations]);
  assert.equal(varied.style, 1);
  assert.deepEqual(varied.variations, axes);
  assert.equal(tcall('isSupportedAxes(I)Z', base, [0x77676874]), 1);
  assert.equal(tcall('isSupportedAxes(I)Z', base, [0x6e6f7065]), 0);

  // 自定义字体表、fallback 与别名
  const customMap = vm.allocateRawObject('Ljava/util/HashMap;');
  customMap.$peer = { map: new Map([['custom', base]]) };
  const fallback = { $data: [base] };
  const aliases = vm.allocateRawObject('Ljava/util/HashMap;');
  aliases.$peer = { map: new Map([['alias', 'custom']]) };
  tstat('initSystemDefaultTypefaces(Ljava/util/Map;Ljava/util/List;Ljava/util/Map;)V', [customMap, fallback, aliases]);
  assert.equal(tstat('getSystemFontMap()Ljava/util/Map;').$peer.map.get('custom'), base);
  const fallbacks = tcall('getFallback()Ljava/util/List;', base);
  assert.deepEqual(fallbacks.$data, [base]);

  // 序列化 / 反序列化与共享内存
  const memory = tstat('serializeFontMap(Ljava/util/Map;)Landroid/os/SharedMemory;', [customMap]);
  assert.equal(memory.$peer.size, 1);
  assert.equal(tstat('getSystemFontMapSharedMemory()Landroid/os/SharedMemory;'), memory);
  const targetMap = vm.allocateRawObject('Ljava/util/HashMap;');
  targetMap.$peer = { map: new Map() };
  const ids = tstat('deserializeFontMap(Ljava/nio/ByteBuffer;Ljava/util/Map;)[J',
    [{ $peer: { map: new Map([['a', base], ['b', base]]) } }, targetMap]);
  assert.equal(ids.$data.length, 2);
  assert.deepEqual(Array.from(ids.$data), [1n, 2n]);
  assert.equal(targetMap.$peer.map.size, 2);

  const replacement = vm.allocateRawObject('Ljava/util/HashMap;');
  replacement.$peer = { map: new Map([['replaced', base]]) };
  tstat('setSystemFontMap(Ljava/util/Map;)V', [replacement]);
  assert.equal(tstat('getSystemFontMap()Ljava/util/Map;').$peer.map.get('replaced'), base);
  tstat('destroySystemFontMap()V');
  assert.equal(tstat('getSystemFontMapSharedMemory()Landroid/os/SharedMemory;'), null);
  tstat('loadPreinstalledSystemFontMap()V');
  assert.equal(tstat('getSystemFontMap()Ljava/util/Map;').$peer.map.size, 4);
  const restoredMemory = tstat('serializeFontMap(Ljava/util/Map;)Landroid/os/SharedMemory;',
    [tstat('getSystemFontMap()Ljava/util/Map;')]);
  tstat('destroySystemFontMap()V');
  tstat('setSystemFontMap(Landroid/os/SharedMemory;)V', [restoredMemory]);
  assert.equal(tstat('getSystemFontMapSharedMemory()Landroid/os/SharedMemory;'), restoredMemory);
  assert.equal(tstat('getSystemFontMap()Ljava/util/Map;').$peer.map.size, 4);
}

/* 61. WebSettings 与 Sensor：隐藏开关、上报模式、UUID 与 InputSensorInfo 构造 */
{
  const WS = 'Landroid/webkit/WebSettings;';
  const ws = vm.allocateRawObject(WS);
  ws.$peer = { vm };
  const wscall = (key, args = []) => peerCall(WS, key, ws, args);

  assert.equal(wscall('getNavDump()Z'), false);
  wscall('setNavDump(Z)V', [true]);
  assert.equal(wscall('getNavDump()Z'), true);
  assert.equal(wscall('getUseWebViewBackgroundForOverscrollBackground()Z'), false);
  wscall('setUseWebViewBackgroundForOverscrollBackground(Z)V', [true]);
  assert.equal(wscall('getUseWebViewBackgroundForOverscrollBackground()Z'), true);
  wscall('setAcceptThirdPartyCookies(Z)V', [true]);
  assert.equal(wscall('getAcceptThirdPartyCookies()Z'), true);
  wscall('setUseDoubleTree(Z)V', [true]);
  assert.equal(wscall('getUseDoubleTree()Z'), true);
  assert.equal(wscall('getUserAgent()I'), 0);
  wscall('setUserAgent(I)V', [3]);
  assert.equal(wscall('getUserAgent()I'), 3);
  wscall('setPluginsEnabled(Z)V', [true]);
  assert.equal(wscall('getPluginsEnabled()Z'), true);
  assert.equal(wscall('getPluginsPath()Ljava/lang/String;'), '');
  wscall('setPluginsPath(Ljava/lang/String;)V', ['/system/lib/plugins']);
  assert.equal(wscall('getPluginsPath()Ljava/lang/String;'), '/system/lib/plugins');
  wscall('setVideoOverlayForEmbeddedEncryptedVideoEnabled(Z)V', [true]);
  assert.equal(wscall('getVideoOverlayForEmbeddedEncryptedVideoEnabled()Z'), true);

  const S = 'Landroid/hardware/Sensor;';
  const sensor = vm.allocateRawObject(S);
  const flags = 1 | 2 | 8 | 16 | 32768;
  call(S, '<init>(Landroid/hardware/input/InputSensorInfo;)V', sensor, [{
    $peer: {
      name: 'Test Sensor',
      vendor: 'apk.js',
      version: 2,
      handle: 42,
      id: 7,
      type: 1,
      maxRange: 10,
      resolution: 0.1,
      power: 0.5,
      minDelay: 2000,
      maxDelay: 8000,
      fifoReservedEventCount: 4,
      fifoMaxEventCount: 128,
      stringType: 'android.sensor.accelerometer',
      requiredPermission: 'android.permission.TEST',
      flags,
    },
  }]);
  assert.equal(call(S, 'getName()Ljava/lang/String;', sensor), 'Test Sensor');
  assert.equal(call(S, 'getVersion()I', sensor), 2);
  assert.equal(call(S, 'getHandle()I', sensor), 42);
  assert.equal(call(S, 'getId()I', sensor), 7);
  assert.equal(call(S, 'getMaxDelay()I', sensor), 8000);
  assert.equal(call(S, 'getFifoReservedEventCount()I', sensor), 4);
  assert.equal(call(S, 'getFifoMaxEventCount()I', sensor), 128);
  assert.equal(call(S, 'getRequiredPermission()Ljava/lang/String;', sensor), 'android.permission.TEST');
  assert.equal(call(S, 'getReportingMode()I', sensor), 1);
  assert.equal(call(S, 'isWakeUpSensor()Z', sensor), 1);
  assert.equal(call(S, 'isDynamicSensor()Z', sensor), 1);
  assert.equal(call(S, 'isAdditionalInfoSupported()Z', sensor), 1);
  assert.equal(call(S, 'isDataInjectionSupported()Z', sensor), 1);
  assert.equal(call(S, 'isDirectChannelTypeSupported(I)Z', sensor, [1]), 1);
  assert.equal(call(S, 'isDirectChannelTypeSupported(I)Z', sensor, [3]), 0);
  assert.equal(call(S, 'getHighestDirectReportRateLevel()I', sensor), 3);
  const uuid = call(S, 'getUuid()Ljava/util/UUID;', sensor, [], vm);
  assert.equal(uuid.$peer.text, '00000000-0000-0000-0000-000000000001');
  assert.equal(call(S, 'getUuid()Ljava/util/UUID;', sensor, [], vm), uuid);

  const maxLen = (type) => stat(S, 'getMaxLengthValuesArray(Landroid/hardware/Sensor;I)I', [{ type }, 31]);
  assert.equal(maxLen(11), 5);
  assert.equal(maxLen(15), 6);
  assert.equal(maxLen(1), 3);

  // buildSensors 生成的默认传感器带上 flags/id/handle
  const SM = 'Landroid/hardware/SensorManager;';
  const sm = vm.allocateRawObject(SM);
  sm.$peer = { vm };
  const accel = peerCall(SM, 'getDefaultSensor(I)Landroid/hardware/Sensor;', sm, [1]);
  assert.equal(accel.id, 1);
  assert.equal(accel.handle, 1);
  assert.equal(accel.flags, 0);
  assert.equal(call(S, 'getReportingMode()I', accel), 0);
  assert.ok(call(S, 'getUuid()Ljava/util/UUID;', accel, [], vm).$peer.text);
  const light = peerCall(SM, 'getDefaultSensor(I)Landroid/hardware/Sensor;', sm, [5]);
  assert.equal(light.flags, 2);
  assert.equal(call(S, 'getReportingMode()I', light), 1);
}

/* 62. Bundle 与 ColorStateList：配对构造、Parcel 尺寸、过滤、XML 与状态查询 */
{
  const B = 'Landroid/os/Bundle;';
  const bstat = (key, args = []) => stat(B, key, args);
  const bcall = (key, self, args = []) => peerCall(B, key, self, args);

  const pair = bstat('forPair(Ljava/lang/String;Ljava/lang/String;)Landroid/os/Bundle;', ['key', 'value']);
  assert.equal(bcall('getString(Ljava/lang/String;)Ljava/lang/String;', pair, ['key']), 'value');
  const bundle = vm.instantiate(B, []);
  assert.equal(bcall('setAllowFds(Z)Z', bundle, [true]), false);
  assert.equal(bcall('setAllowFds(Z)Z', bundle, [false]), true);
  bcall('setDefusable(Z)V', bundle, [true]);
  assert.equal(bundle.$peer.defusable, true);
  assert.equal(bstat('setDefusable(Landroid/os/Bundle;Z)Landroid/os/Bundle;', [bundle, false]), bundle);
  assert.equal(bundle.$peer.defusable, false);
  assert.equal(bcall('getSize()I', bundle), 0);
  const parcelBundle = vm.allocateRawObject(B);
  parcelBundle.$peer = { map: new Map() };
  bcall('<init>(Landroid/os/Parcel;)V', parcelBundle, [{ $peer: { dataSize: 16 } }]);
  assert.equal(bcall('getSize()I', parcelBundle), 16);

  bcall('putString(Ljava/lang/String;Ljava/lang/String;)V', bundle, ['name', 'apk.js']);
  bcall('putObject(Ljava/lang/String;Ljava/lang/Object;)V', bundle, ['object', { id: 1 }]);
  bcall('putIBinder(Ljava/lang/String;Landroid/os/IBinder;)V', bundle, ['binder', { binder: true }]);
  bcall('putParcelableList(Ljava/lang/String;Ljava/util/List;)V', bundle, ['list', { $data: [1, 2] }]);
  bcall('putChar(Ljava/lang/String;C)V', bundle, ['letter', 65]);
  assert.equal(bcall('getChar(Ljava/lang/String;C)C', bundle, ['letter', 66]), 65);
  assert.equal(bcall('getChar(Ljava/lang/String;C)C', bundle, ['missing', 66]), 66);
  assert.deepEqual(bcall('getIBinder(Ljava/lang/String;)Landroid/os/IBinder;', bundle, ['binder']), { binder: true });
  const filtered = bcall('filterValues()Landroid/os/Bundle;', bundle);
  assert.notEqual(filtered.$peer.map, bundle.$peer.map);
  assert.equal(filtered.$peer.map.get('name'), 'apk.js');
  assert.equal(bcall('toShortString()Ljava/lang/String;', vm.instantiate(B, [])), 'Bundle[EMPTY]');
  assert.ok(bcall('toShortString()Ljava/lang/String;', bundle).startsWith('Bundle[{'));
  const proto = { $peer: {} };
  bcall('dumpDebug(Landroid/util/proto/ProtoOutputStream;J)V', bundle, [proto, 9n]);
  assert.equal(proto.$peer.written[0].fieldId, 9);
  assert.ok(Array.isArray(proto.$peer.written[0].bundle));

  // ColorStateList
  const CSL = 'Landroid/content/res/ColorStateList;';
  const focus = 0x01010020;
  const stateSpecs = [[focus], []];
  const stateArray = vm.newArray('[[I', 2, null);
  stateArray.$data[0] = vm.newArray('[I', 1, [focus]);
  stateArray.$data[1] = vm.newArray('[I', 0, []);
  const colorArray = vm.newArray('[I', 2, [0xff112233, 0xff445566]);
  const csl = vm.instantiate(CSL, [stateArray, colorArray]);
  const ccall = (key, args = []) => peerCall(CSL, key, csl, args);
  const cstat = (key, args = []) => stat(CSL, key, args);
  assert.equal(ccall('hasFocusStateSpecified()Z'), 1);
  assert.equal(ccall('isOpaque()Z'), 1);
  assert.equal(ccall('getChangingConfigurations()I'), 0);
  assert.equal(ccall('canApplyTheme()Z'), 0);
  assert.equal(ccall('hasState(I)Z', [focus]), 1);
  assert.equal(ccall('hasState(I)Z', [123]), 0);
  assert.deepEqual(Array.from(ccall('getColors()[I').$data), [0xff112233, 0xff445566]);
  const states = ccall('getStates()[[I');
  assert.equal(states.$data.length, 2);
  assert.deepEqual(Array.from(states.$data[0].$data), [focus]);

  const shifted = ccall('withLStar(F)Landroid/content/res/ColorStateList;', [50]);
  assert.equal(shifted.$peer.lStar, 50);
  assert.equal(shifted.$peer.colors.length, 2);
  assert.equal(((shifted.$peer.colors[0] >>> 24) & 0xff), 0xff);
  const themed = ccall('obtainForTheme(Landroid/content/res/Resources$Theme;)Landroid/content/res/ColorStateList;', [null]);
  assert.notEqual(themed, csl);
  assert.notEqual(themed.$peer.colors, csl.$peer.colors);
  assert.deepEqual(themed.$peer.colors, csl.$peer.colors);
  const constantState = ccall('getConstantState()Landroid/content/res/ConstantState;');
  const recreated = constantState.$peer.newInstance();
  assert.deepEqual(recreated.$peer.colors, csl.$peer.colors);
  assert.equal(ccall('describeContents()I'), 0);
  ccall('writeToParcel(Landroid/os/Parcel;I)V', [null, 0]);

  const resources = { getColorStateList(id) { return id === 7 ? { states: [[]], colors: [0xff000000], color: 0xff000000 } : null; } };
  const fromXml = cstat('createFromXml(Landroid/content/res/Resources;Lorg/xmlpull/v1/XmlPullParser;)Landroid/content/res/ColorStateList;',
    [resources, { $peer: { resId: 7 } }]);
  assert.deepEqual(Array.from(fromXml.$peer.colors), [0xff000000]);
  assert.equal(fromXml.$peer.states.length, 1);
  const emptyXml = cstat('createFromXml(Landroid/content/res/Resources;Lorg/xmlpull/v1/XmlPullParser;Landroid/content/res/Resources$Theme;)Landroid/content/res/ColorStateList;',
    [null, {}, null]);
  assert.deepEqual(Array.from(emptyXml.$peer.colors), [0]);
}

/* 63. Handler 与 VibrationEffect：主线程 Handler、等价消息清理、振动效果缩放 */
{
  const H = 'Landroid/os/Handler;';
  if (!vm.messageQueue) vm.messageQueue = new MessageQueue(vm);
  const hstat = (key, args = []) => stat(H, key, args);
  const main = hstat('getMain()Landroid/os/Handler;');
  assert.ok(main);
  assert.equal(hstat('getMain()Landroid/os/Handler;'), main);
  assert.equal(hstat('mainIfNull(Landroid/os/Handler;)Landroid/os/Handler;', [null]), main);
  assert.equal(hstat('mainIfNull(Landroid/os/Handler;)Landroid/os/Handler;', [main]), main);

  const handler = vm.instantiate(H, []);
  const hcall = (key, args = []) => peerCall(H, key, handler, args);
  let ran = false;
  const runnable = () => { ran = true; };
  assert.equal(hcall('postDelayed(Ljava/lang/Runnable;IJ)Z', [runnable, 7, 100000]), true);
  assert.equal(handler.$peer.handler.tasks.size, 1);
  assert.equal(handler.$peer.handler.tasks.values().next().value.meta.what, 7);
  assert.equal(hcall('hasMessagesOrCallbacks()Z'), true);
  assert.equal(hcall('hasEqualMessages(ILjava/lang/Object;)Z', [7, null]), true);
  assert.equal(hcall('hasEqualMessages(ILjava/lang/Object;)Z', [8, null]), false);
  assert.equal(hcall('hasEqualMessages(ILjava/lang/Object;)Z', [7, { token: 1 }]), false);
  assert.equal(hcall('getTraceName(Landroid/os/Message;)Ljava/lang/String;', [{ what: 5 }]), 'handler: what=5');
  const lines = [];
  hcall('dumpMine(Landroid/util/Printer;Ljava/lang/String;)V', [{ $peer: { println(line) { lines.push(line); } } }, 'mine: ']);
  assert.deepEqual(lines, ['mine: what=7']);
  hcall('removeEqualMessages(ILjava/lang/Object;)V', [7, null]);
  assert.equal(handler.$peer.handler.tasks.size, 0);

  // removeCallbacksAndEqualMessages 依据 obj 精确移除
  const token = { token: true };
  hcall('sendMessageDelayed(Landroid/os/Message;J)Z', [{
    $peer: { what: 9, obj: token, callback: null },
  }, 100000]);
  assert.equal(hcall('hasEqualMessages(ILjava/lang/Object;)Z', [9, token]), true);
  hcall('removeCallbacksAndEqualMessages(Ljava/lang/Object;)V', [token]);
  assert.equal(handler.$peer.handler.tasks.size, 0);

  // runWithScissors 同步执行；executeOrSendMessage 优先执行 callback
  assert.equal(hcall('runWithScissors(Ljava/lang/Runnable;J)Z', [runnable, 0]), true);
  assert.equal(ran, true);
  let executed = false;
  assert.equal(hcall('executeOrSendMessage(Landroid/os/Message;)Z', [{
    $peer: { callback: () => { executed = true; } },
  }]), true);
  assert.equal(executed, true);

  // 异步构造器记录 async 标志
  const asyncHandler = vm.allocateRawObject(H);
  asyncHandler.$peer = { vm };
  peerCall(H, '<init>(Z)V', asyncHandler, [true]);
  assert.equal(asyncHandler.$peer.handler.async, true);
  const callbackHandler = vm.allocateRawObject(H);
  callbackHandler.$peer = { vm };
  peerCall(H, '<init>(Landroid/os/Handler$Callback;Z)V', callbackHandler, [{ $peer: {} }, true]);
  assert.equal(callbackHandler.$peer.handler.async, true);
  const looperHandler = vm.allocateRawObject(H);
  looperHandler.$peer = { vm };
  peerCall(H, '<init>(Landroid/os/Handler$Callback;Z)V', looperHandler, [null, false]);
  assert.equal(looperHandler.$peer.handler.async, false);
  hcall('removeCallbacksAndMessages(Ljava/lang/Object;)V', [null]);

  // VibrationEffect
  const VE = 'Landroid/os/VibrationEffect;';
  const vstat = (key, args = []) => stat(VE, key, args);
  const vcall = (key, self, args = []) => call(VE, key, self, args);
  const click = vstat('createPredefined(I)Landroid/os/VibrationEffect;', [0]);
  assert.equal(click.id, 0);
  assert.equal(click.duration, 20);
  assert.equal(vstat('get(I)Landroid/os/VibrationEffect;', [2]).duration, 10);
  assert.equal(vstat('get(I)Landroid/os/VibrationEffect;', [99]), null);
  assert.equal(vstat('get(IZ)Landroid/os/VibrationEffect;', [99, true]).id, 0);
  assert.equal(vstat('get(Landroid/net/Uri;Landroid/content/Context;)Landroid/os/VibrationEffect;', [{}, null]), null);

  const oneShot = vstat('createOneShot(JI)Landroid/os/VibrationEffect;', [100n, 200]);
  const half = vcall('scale(F)Landroid/os/VibrationEffect;', oneShot, [0.5]);
  assert.equal(half.amplitudes[1], 100);
  assert.equal(oneShot.amplitudes[1], 200);
  assert.equal(vstat('scale(FF)F', [2.5, 2]), 5);
  const light = vcall('applyEffectStrength(I)Landroid/os/VibrationEffect;', oneShot, [0]);
  assert.equal(light.amplitudes[1], 100);
  assert.equal(light.strength, 0);
  const strong = vcall('applyEffectStrength(I)Landroid/os/VibrationEffect;', oneShot, [2]);
  assert.equal(strong.amplitudes[1], 255);
  assert.equal(vcall('resolve(I)Landroid/os/VibrationEffect;', oneShot, [3]), oneShot);
  assert.equal(vcall('describeContents()I', oneShot), 0);
  vcall('validate()V', oneShot);
  assert.equal(vstat('effectIdToString(I)Ljava/lang/String;', [0]), 'EFFECT_CLICK');
  assert.equal(vstat('effectIdToString(I)Ljava/lang/String;', [99]), 'EFFECT_UNKNOWN');
  assert.equal(vstat('effectStrengthToString(I)Ljava/lang/String;', [0]), 'EFFECT_STRENGTH_LIGHT');
  assert.equal(vstat('effectStrengthToString(I)Ljava/lang/String;', [2]), 'EFFECT_STRENGTH_STRONG');

  const composition = vstat('startComposition()Landroid/os/VibrationEffect$Composition;');
  assert.equal(composition.$peer.addPrimitive(1, 1), composition);
  const composed = composition.$peer.build();
  assert.equal(composed.duration, 20);
  assert.deepEqual(composed.timings, [0, 20]);
  assert.deepEqual(composed.amplitudes, [0, 255]);
  const waveform = vstat('startWaveform()Landroid/os/VibrationEffect$WaveformBuilder;');
  waveform.$peer.addSegment(50, 128);
  waveform.$peer.setRepeatIndex(0);
  const built = waveform.$peer.build();
  assert.equal(built.duration, 50);
  assert.equal(built.repeat, 0);
  assert.deepEqual(built.timings, [0, 50]);
  assert.deepEqual(built.amplitudes, [0, 128]);
}

/* 64. Camera / MediaStore / OverScroller：相机状态、媒体扫描与过滚动 */
{
  const CAM = 'Landroid/hardware/Camera;';
  const camera = stat(CAM, 'open(I)Landroid/hardware/Camera;', [0]);
  const cpeer = camera.$peer;
  const cc = (key, args = []) => call(CAM, key, cpeer, args);
  cc('startPreview()V');
  assert.equal(cc('previewEnabled()Z'), 1);
  cc('stopPreview()V');
  assert.equal(cc('previewEnabled()Z'), 0);
  const surface = { $descriptor: 'Landroid/view/Surface;' };
  cc('setPreviewSurface(Landroid/view/Surface;)V', [surface]);
  assert.equal(cpeer.previewSurface, surface);
  const buffer = vm.newArray('[B', 3, [1, 2, 3]);
  cc('addRawImageCallbackBuffer([B)V', [buffer]);
  assert.equal(cpeer.rawImageBuffers.length, 1);
  const allocation = cc('createPreviewAllocation(Landroid/renderscript/RenderScript;I)Landroid/renderscript/Allocation;', [null, 256]);
  assert.equal(allocation.$peer.usage, 256);
  assert.equal(allocation.$peer.byteCount, 1920 * 1080 * 4);
  cc('setPreviewCallbackAllocation(Landroid/renderscript/Allocation;)V', [allocation]);
  assert.equal(cpeer.previewCallbackAllocation, allocation);
  assert.equal(cc('disableShutterSound()Z'), true);
  assert.equal(cpeer.shutterSoundDisabled, true);
  const detailed = { $descriptor: 'Landroid/hardware/Camera$ErrorCallback;' };
  cc('setDetailedErrorCallback(Landroid/hardware/Camera$ErrorCallback;)V', [detailed]);
  assert.equal(cpeer.detailedErrorCallback, detailed);
  cc('setAudioRestriction(I)V', [2]);
  assert.equal(cc('getAudioRestriction()I'), 2);

  const legacy = stat(CAM, 'openLegacy(II)Landroid/hardware/Camera;', [1, 256]);
  assert.equal(legacy.$peer.legacy, true);
  assert.equal(legacy.$peer.halVersion, 256);
  const uninitialized = stat(CAM, 'openUninitialized()Landroid/hardware/Camera;');
  assert.equal(uninitialized.$peer.connected, false);
  assert.equal(uninitialized.$peer.id, -1);
  assert.equal(stat(CAM, 'checkInitErrors(I)Z', [0]), 0);
  assert.equal(stat(CAM, 'checkInitErrors(I)Z', [1]), 1);
  const empty = stat(CAM, 'getEmptyParameters()Landroid/hardware/Camera$Parameters;');
  assert.equal(empty.$peer.values, undefined);
  const source = stat(CAM, 'getEmptyParameters()Landroid/hardware/Camera$Parameters;');
  source.$peer.values = new Map([['zoom', '5']]);
  const copied = stat(CAM, 'getParametersCopy(Landroid/hardware/Camera$Parameters;)Landroid/hardware/Camera$Parameters;', [source]);
  assert.equal(copied.$peer.values.get('zoom'), '5');
  copied.$peer.values.set('zoom', '9');
  assert.equal(source.$peer.values.get('zoom'), '5');

  // MediaStore
  const MS = 'Landroid/provider/MediaStore;';
  const builder = vm.allocateRawObject('Landroid/net/Uri$Builder;');
  builder.$peer = { $query: 'foo=1' };
  const pendingBuilder = stat(MS, 'setIncludePending(Landroid/net/Uri$Builder;)Landroid/net/Uri$Builder;', [builder]);
  assert.equal(pendingBuilder, builder);
  assert.equal(builder.$peer.$query, 'foo=1&include-pending=true');
  assert.equal(stat(MS, 'getIncludePending(Landroid/net/Uri;)Z',
    [{ $peer: { $query: 'include-pending=true' } }]), 1);
  assert.equal(stat(MS, 'getIncludePending(Landroid/net/Uri;)Z', [{ $peer: { $query: 'foo=1' } }]), 0);
  const legacyUri = stat(MS, 'rewriteToLegacy(Landroid/net/Uri;)Landroid/net/Uri;',
    [{ $peer: { $scheme: 'content', $authority: 'media', $path: '/external/images/media/5' } }]);
  assert.equal(legacyUri.$peer.$value, 'file:///storage/emulated/0/images/media/5');
  assert.equal(stat(MS, 'rewriteToLegacy(Landroid/net/Uri;)Landroid/net/Uri;',
    [{ $peer: { $scheme: 'content', $authority: 'media', $path: '/internal/images/media/5' } }]), null);

  stat(MS, 'startLegacyMigration(Landroid/content/ContentResolver;Ljava/lang/String;)V', [null, 'external_primary']);
  assert.equal(vm.__mediaStoreMigrations.get('external_primary').state, 'started');
  stat(MS, 'finishLegacyMigration(Landroid/content/ContentResolver;Ljava/lang/String;)V', [null, 'external_primary']);
  assert.equal(vm.__mediaStoreMigrations.get('external_primary').state, 'finished');
  assert.equal(stat(MS, 'getVolumeName(Ljava/io/File;)Ljava/lang/String;', [vm.makeFile('/storage/emulated/0/DCIM')]), 'external_primary');
  assert.equal(stat(MS, 'getVolumeName(Ljava/io/File;)Ljava/lang/String;', [vm.makeFile('/storage/1A2B-3C4D/x')]), '1A2B-3C4D');
  assert.equal(stat(MS, 'getVolumeName(Ljava/io/File;)Ljava/lang/String;', [vm.makeFile('/data/local/tmp')]), null);
  assert.equal(stat(MS, 'checkArgumentVolumeName(Ljava/lang/String;)Ljava/lang/String;', ['external_primary']), 'external_primary');
  assert.throws(() => stat(MS, 'checkArgumentVolumeName(Ljava/lang/String;)Ljava/lang/String;', ['../evil']));
  assert.equal(stat(MS, 'getGeneration(Landroid/content/ContentResolver;Ljava/lang/String;)J', [null, 'external_primary']), 1n);
  vm.__mediaStoreGenerations.set('external_primary', 7n);
  assert.equal(stat(MS, 'getGeneration(Landroid/content/ContentResolver;Ljava/lang/String;)J', [null, 'external_primary']), 7n);
  stat(MS, 'resolvePlaylistMembers(Landroid/content/ContentResolver;Landroid/net/Uri;)V',
    [null, { $peer: { $value: 'content://media/external/playlists/1' } }]);
  assert.deepEqual(vm.__mediaStorePlaylistResolves, ['content://media/external/playlists/1']);
  stat(MS, 'runIdleMaintenance(Landroid/content/ContentResolver;)V', [null]);
  assert.ok(vm.__mediaStoreIdleMaintenanceAt > 0);
  stat(MS, 'waitForIdle(Landroid/content/ContentResolver;)V', [null]);
  assert.ok(vm.__mediaStoreWaitForIdleAt > 0);
  const scanned = stat(MS, 'scanFile(Landroid/content/ContentResolver;Ljava/io/File;)Landroid/net/Uri;',
    [null, vm.makeFile('/storage/emulated/0/DCIM/a.jpg')]);
  assert.equal(scanned.$peer.$value, 'content://media/external/images/media/1');
  stat(MS, 'scanVolume(Landroid/content/ContentResolver;Ljava/lang/String;)V', [null, 'external_primary']);
  assert.equal(vm.__mediaStoreVolumeScans.length, 1);
  assert.equal(vm.__mediaStoreVolumeScans[0].volume, 'external_primary');
  assert.ok(vm.__mediaStoreVolumeScans[0].scannedAt > 0);

  // OverScroller
  const OS = 'Landroid/widget/OverScroller;';
  const scroller = vm.allocateRawObject(OS);
  const sc = (key, args = []) => call(OS, key, scroller, args);
  sc('<init>(Landroid/content/Context;Landroid/view/animation/Interpolator;FF)V', [null, null, true, 0.015]);
  assert.equal(scroller.scrollerFlywheel, true);
  assert.equal(scroller.scrollerFriction, 0.015);
  sc('startScroll(IIIII)V', [0, 0, 100, 0, 1000]);
  assert.equal(sc('getDuration()I'), 1000);
  assert.ok(sc('getCurrVelocity()F') > 0);
  sc('setFinalX(I)V', [50]);
  assert.equal(sc('getFinalX()I'), 50);
  sc('setFinalY(I)V', [40]);
  assert.equal(sc('getFinalY()I'), 40);
  sc('fling(IIIIIIII)V', [100, 100, 1000, 0, 0, 500, 0, 500]);
  assert.equal(sc('getFinalX()I'), 300);
  assert.equal(scroller.scrollerMaxX, 500);
  sc('fling(IIIIIIIIII)V', [0, 0, 10000, 0, 0, 100, 50, 0, 100, 50]);
  assert.equal(sc('getFinalX()I'), 150);
  scroller.scrollerCurrX = 160;
  assert.equal(sc('isOverScrolled()Z'), 1);
  scroller.scrollerCurrX = 100;
  assert.equal(sc('isOverScrolled()Z'), 0);
  sc('forceFinished(Z)V', [false]);
  sc('startScroll(IIIII)V', [0, 0, 100, 0, 1000]);
  assert.equal(sc('isScrollingInDirection(FF)Z', [100, 0]), 1);
  assert.equal(sc('isScrollingInDirection(FF)Z', [-100, 0]), 0);
  sc('notifyHorizontalEdgeReached(III)V', [0, 100, 20]);
  assert.equal(sc('getStartX()I'), 100);
  assert.equal(sc('getFinalX()I'), 120);
  sc('springBack(IIIIII)Z', [120, 0, 0, 100, 0, 100]);
  assert.equal(sc('getFinalX()I'), 100);
}

/* 65. Resources$Theme 与 Xml：主题属性、SAX 派发与序列化 */
{
  const THEME = 'Landroid/content/res/Resources$Theme;';
  const theme = {};
  const tc = (key, args = []) => call(THEME, key, theme, args);
  const themeNames = tc('getTheme()[Ljava/lang/String;');
  assert.ok(themeNames.$data.includes('windowActionBar'));
  const attrs = intArray([0x01010001, 0x01010002]);
  const outAttrs = intArray([0, 0]);
  const resolved = tc('resolveAttributes([I[I)Landroid/content/res/TypedArray;', [attrs, outAttrs]);
  assert.ok(resolved);
  assert.deepEqual(Array.from(outAttrs.$data), [0x01010001, 0x01010002]);

  const previousResources = vm.resources;
  vm.resources = {
    table: {
      entries: new Map([
        [0x01010001, { key: 'windowActionBar' }],
        [0x01010002, { key: 'windowNoTitle' }],
        [0x01010003, { key: 'notInTheme' }],
      ]),
    },
    getDrawable: () => null,
  };
  assert.deepEqual(Array.from(tc('getAllAttributes()[I').$data), [0x01010001, 0x01010002]);
  assert.equal(tc('getResources()Landroid/content/res/Resources;'), vm.resources);
  assert.equal(tc('getDrawable(I)Landroid/graphics/drawable/Drawable;', [0x7f020001]), null);
  const key1 = tc('getKey()Landroid/content/res/Resources$ThemeKey;');
  const key2 = tc('getKey()Landroid/content/res/Resources$ThemeKey;');
  assert.equal(key1, key2);
  assert.ok(key1.$peer.hashCode > 0);
  vm.resources = previousResources;

  theme.changingConfigurations = 4;
  assert.equal(tc('getChangingConfigurations()I'), 4);
  tc('applyStyle(IZ)V', [0x7f010001, true]);
  assert.equal(theme.appliedStyle, 0x7f010001);
  assert.equal(tc('getChangingConfigurations()I'), 5);
  tc('dump(ILjava/lang/String;Ljava/lang/String;)V', [3, 'Theme', '  ']);
  assert.deepEqual(theme.lastDump, { priority: 3, tag: 'Theme', prefix: '  ' });
  tc('rebase()V');
  assert.equal(theme.rebased, true);
  const encoded = [];
  tc('encode(Landroid/view/ViewHierarchyEncoder;)V', [{ addProperty: (name, value) => encoded.push([name, value]) }]);
  assert.equal(encoded.length, 1);
  assert.equal(encoded[0][0], 'theme');
  assert.equal(theme.encodedTheme, encoded[0][1]);
  const explicit = tc('getExplicitStyle(Landroid/util/AttributeSet;)I', [{
    $attrNode: { attrs: [{ name: 'style', dataType: 0x01, data: 0x7f0b0001, value: '@style/AppTheme' }] },
  }]);
  assert.equal(explicit, 0x7f0b0001);
  assert.deepEqual(Array.from(tc('getAttributeResolutionStack(III)[I', [0x01010001, 0x7f0b0001, 0x7f0b0002]).$data),
    [0x01010001, 0x7f0b0001, 0x7f0b0002]);

  // Xml：SAX 派发与序列化
  const XML = 'Landroid/util/Xml;';
  const xmlStat = (key, args = []) => stat(XML, key, args);
  const events = [];
  vm.registry.registerNative(new NativeClassDef('Ltest/SaxHandler;', {
    super: 'Ljava/lang/Object;',
    methods: {
      'startDocument()V': () => { events.push('startDocument'); },
      'endDocument()V': () => { events.push('endDocument'); },
      'startElement(Ljava/lang/String;Ljava/lang/String;Ljava/lang/String;Lorg/xml/sax/Attributes;)V': (_self, [uri, local, qname, attributes]) => {
        events.push(['start', local, qname, attributes.$attrs.length]);
      },
      'endElement(Ljava/lang/String;Ljava/lang/String;Ljava/lang/String;)V': (_self, [uri, local]) => {
        events.push(['end', local]);
      },
      'characters([CII)V': (_self, [chars, start, length]) => {
        let text = '';
        for (let index = 0; index < length; index++) text += String.fromCharCode(chars.$data[start + index]);
        events.push(['text', text]);
      },
    },
  }));
  const handler = vm.allocateRawObject('Ltest/SaxHandler;');
  xmlStat('parse(Ljava/lang/String;Lorg/xml/sax/ContentHandler;)V',
    ['<root a="1"><child>hi</child></root>', handler]);
  assert.deepEqual(events, [
    'startDocument',
    ['start', 'root', 'root', 1],
    ['start', 'child', 'child', 0],
    ['text', 'hi'],
    ['end', 'child'],
    ['end', 'root'],
    'endDocument',
  ]);

  const serializer = xmlStat('newSerializer()Lorg/xmlpull/v1/XmlSerializer;');
  serializer.$peer.startDocument('UTF-8');
  serializer.$peer.startTag(null, 'root');
  serializer.$peer.attribute(null, 'n', '1');
  serializer.$peer.text('hi');
  serializer.$peer.endTag(null, 'root');
  serializer.$peer.endDocument();
  assert.equal(serializer.$peer.buffer, "<?xml version='1.0' encoding='UTF-8' ?><root n=\"1\">hi</root>");
  const typed = xmlStat('newFastSerializer()Landroid/util/TypedXmlSerializer;');
  typed.$peer.startDocument('utf-8');
  typed.$peer.startTag(null, 'node');
  typed.$peer.attributeInt(null, 'count', 7);
  typed.$peer.attributeBoolean(null, 'on', true);
  typed.$peer.endTag(null, 'node');
  assert.equal(typed.$peer.buffer, "<?xml version='1.0' encoding='utf-8' ?><node count=\"7\" on=\"true\"/>");
  assert.equal(xmlStat('newBinarySerializer()Landroid/util/TypedXmlSerializer;').$peer.binary, true);
  const chunks = [];
  const streamSerializer = xmlStat('resolveSerializer(Ljava/io/OutputStream;)Landroid/util/TypedXmlSerializer;',
    [{ $peer: { write: (text) => chunks.push(text) } }]);
  streamSerializer.$peer.startDocument('utf-8');
  streamSerializer.$peer.startTag(null, 'a');
  streamSerializer.$peer.endTag(null, 'a');
  streamSerializer.$peer.flush();
  assert.equal(chunks.join(''), streamSerializer.$peer.buffer);

  const emptyParser = xmlStat('newFastPullParser()Landroid/util/TypedXmlPullParser;');
  assert.equal(call('Lorg/xmlpull/v1/XmlPullParser;', 'getEventType()I', emptyParser), 0);
  assert.equal(call('Lorg/xmlpull/v1/XmlPullParser;', 'next()I', emptyParser), 1);
  assert.equal(xmlStat('newBinaryPullParser()Landroid/util/TypedXmlPullParser;').$binary, true);
  const textStream = { $peer: { $streamData: new TextEncoder().encode('<a x="2"/>') } };
  const resolvedParser = xmlStat('resolvePullParser(Ljava/io/InputStream;)Landroid/util/TypedXmlPullParser;', [textStream]);
  assert.equal(resolvedParser.$binary, false);
  call('Lorg/xmlpull/v1/XmlPullParser;', 'next()I', resolvedParser);
  assert.equal(call('Lorg/xmlpull/v1/XmlPullParser;', 'getName()Ljava/lang/String;', resolvedParser), 'a');
  const binaryStream = { $peer: { $streamData: new Uint8Array([3, 0, 8, 0, 1, 2]) } };
  assert.equal(xmlStat('resolvePullParser(Ljava/io/InputStream;)Landroid/util/TypedXmlPullParser;', [binaryStream]).$binary, true);
  assert.equal(xmlStat('findEncodingByName(Ljava/lang/String;)Landroid/util/Xml$Encoding;', ['utf_8']).$peer.name, 'UTF-8');
  assert.equal(xmlStat('findEncodingByName(Ljava/lang/String;)Landroid/util/Xml$Encoding;', ['gbk']), null);

  const copyParser = xmlStat('resolvePullParser(Ljava/io/InputStream;)Landroid/util/TypedXmlPullParser;', [textStream]);
  const copySerializer = xmlStat('newSerializer()Lorg/xmlpull/v1/XmlSerializer;');
  xmlStat('copy(Lorg/xmlpull/v1/XmlPullParser;Lorg/xmlpull/v1/XmlSerializer;)V', [copyParser, copySerializer]);
  assert.ok(copySerializer.$peer.buffer.includes('<a x="2"/>'));

  const readerEvents = [];
  const readerHandler = vm.allocateRawObject('Ltest/SaxHandler;');
  events.length = 0;
  xmlStat('parse(Ljava/io/Reader;Lorg/xml/sax/ContentHandler;)V',
    [{ $peer: { text: '<r>t</r>' } }, readerHandler]);
  readerEvents.push(...events);
  assert.deepEqual(readerEvents, ['startDocument', ['start', 'r', 'r', 0], ['text', 't'], ['end', 'r'], 'endDocument']);
  events.length = 0;
  xmlStat('parse(Ljava/io/InputStream;Landroid/util/Xml$Encoding;Lorg/xml/sax/ContentHandler;)V',
    [{ $peer: { $streamData: new TextEncoder().encode('<r>t</r>') } }, null, readerHandler]);
  assert.deepEqual(events, ['startDocument', ['start', 'r', 'r', 0], ['text', 't'], ['end', 'r'], 'endDocument']);
}

/* 66. Settings$Global / Canvas / AudioDeviceInfo：设置别名、画布句柄与音频设备换算 */
{
  const G = 'Landroid/provider/Settings$Global;';
  const g = (key, args = []) => stat(G, key, args);
  assert.equal(g('zenModeToString(I)Ljava/lang/String;', [0]), 'ZEN_MODE_OFF');
  assert.equal(g('zenModeToString(I)Ljava/lang/String;', [3]), 'ZEN_MODE_ALARMS');
  assert.equal(g('zenModeToString(I)Ljava/lang/String;', [9]), 'ZEN_MODE_UNKNOWN');
  assert.equal(g('isValidZenMode(I)Z', [0]), 1);
  assert.equal(g('isValidZenMode(I)Z', [3]), 1);
  assert.equal(g('isValidZenMode(I)Z', [4]), 0);
  assert.equal(g('isValidZenMode(I)Z', [-1]), 0);

  const movedSet = { $peer: { setItems: [] } };
  g('getMovedToSecureSettings(Ljava/util/Set;)V', [movedSet]);
  assert.ok(movedSet.$peer.setItems.includes('android_id'));
  const publicKeys = { $peer: { setItems: [] } };
  const privateKeys = { $peer: { setItems: [] } };
  const publicMap = { $peer: { map: new Map() } };
  g('getPublicSettings(Ljava/util/Set;Ljava/util/Set;Landroid/util/ArrayMap;)V', [publicKeys, privateKeys, publicMap]);
  assert.ok(publicKeys.$peer.setItems.includes('screen_brightness'));
  assert.equal(publicMap.$peer.map.get('screen_brightness'), '120');
  assert.ok(privateKeys.$peer.setItems.includes('android_id'));

  assert.equal(g('putString(Landroid/content/ContentResolver;Ljava/lang/String;Ljava/lang/String;Ljava/lang/String;Z)Z',
    [null, 'global_test_a', 'v1', 'tag1']), true);
  assert.equal(g('getStringForUser(Landroid/content/ContentResolver;Ljava/lang/String;I)Ljava/lang/String;',
    [null, 'global_test_a', 0]), 'v1');
  assert.equal(g('putStringForUser(Landroid/content/ContentResolver;Ljava/lang/String;Ljava/lang/String;I)Z',
    [null, 'global_test_b', 'v2', 10]), true);
  assert.equal(g('getStringForUser(Landroid/content/ContentResolver;Ljava/lang/String;I)Ljava/lang/String;',
    [null, 'global_test_b', 10]), 'v2');
  assert.equal(g('getStringForUser(Landroid/content/ContentResolver;Ljava/lang/String;I)Ljava/lang/String;',
    [null, 'global_test_b', 0]), null);
  assert.equal(g('putStringForUser(Landroid/content/ContentResolver;Ljava/lang/String;Ljava/lang/String;Ljava/lang/String;ZIZ)Z',
    [null, 'global_test_c', 'v3', 'tag3', true, 10, true]), true);
  assert.equal(g('getStringForUser(Landroid/content/ContentResolver;Ljava/lang/String;I)Ljava/lang/String;',
    [null, 'global_test_c', 10]), 'v3');
  assert.equal(g('putString(Landroid/content/ContentResolver;Ljava/lang/String;Ljava/lang/String;Ljava/lang/String;ZZ)Z',
    [null, 'global_test_d', 'v4', 'tag4', true, 0]), true);
  assert.equal(g('getStringForUser(Landroid/content/ContentResolver;Ljava/lang/String;I)Ljava/lang/String;',
    [null, 'global_test_d', 0]), 'v4');

  g('resetToDefaults(Landroid/content/ContentResolver;Ljava/lang/String;)V', [null, 'tag1']);
  assert.equal(g('getStringForUser(Landroid/content/ContentResolver;Ljava/lang/String;I)Ljava/lang/String;',
    [null, 'global_test_a', 0]), null);
  assert.equal(g('getStringForUser(Landroid/content/ContentResolver;Ljava/lang/String;I)Ljava/lang/String;',
    [null, 'global_test_d', 0]), 'v4');
  g('resetToDefaultsAsUser(Landroid/content/ContentResolver;Ljava/lang/String;II)V', [null, 'tag3', 0, 10]);
  assert.equal(g('getStringForUser(Landroid/content/ContentResolver;Ljava/lang/String;I)Ljava/lang/String;',
    [null, 'global_test_c', 10]), null);
  g('clearProviderForTest()V');
  assert.equal(g('getStringForUser(Landroid/content/ContentResolver;Ljava/lang/String;I)Ljava/lang/String;',
    [null, 'global_test_d', 0]), null);

  // Canvas 原生句柄、图层与裁剪
  const CV = 'Landroid/graphics/Canvas;';
  const canvas = vm.allocateRawObject(CV);
  const backend = {
    saved: 0,
    restored: 0,
    clips: [],
    save() { this.saved++; },
    restore() { this.restored++; },
    clipRect(l, t, r, b) { this.clips.push([l, t, r, b]); },
  };
  const cc = (key, args = []) => call(CV, key, canvas, args);
  cc('<init>(J)V', [42n]);
  canvas.canvas = backend;
  assert.equal(cc('getNativeCanvasWrapper()J'), 42n);
  cc('setScreenDensity(I)V', [480]);
  assert.equal(canvas.$screenDensity, 480);
  assert.equal(cc('save()I'), 1);
  assert.equal(cc('save(I)I', [1]), 2);
  assert.equal(cc('saveUnclippedLayer(IIII)I', [0, 0, 100, 50]), 3);
  cc('restoreUnclippedLayer(ILandroid/graphics/Paint;)V', [1, null]);
  assert.equal(canvas.$saveDepth, 1);
  assert.equal(cc('clipRectUnion(Landroid/graphics/Rect;)Z', [{ left: 1, top: 2, right: 3, bottom: 4 }]), true);
  assert.deepEqual(backend.clips, [[1, 2, 3, 4]]);
  assert.equal(cc('clipRegion(Landroid/graphics/Region;)Z', [{ $peer: { bounds: { left: 5, top: 6, right: 7, bottom: 8 } } }]), true);
  assert.deepEqual(backend.clips[1], [5, 6, 7, 8]);
  assert.equal(cc('clipRegion(Landroid/graphics/Region;Landroid/graphics/Region$Op;)Z',
    [{ $peer: { bounds: { left: 9, top: 10, right: 11, bottom: 12 } } }, null]), true);
  assert.deepEqual(backend.clips[2], [9, 10, 11, 12]);
  cc('release()V');
  assert.equal(canvas.canvas, null);
  stat(CV, 'freeCaches()V');
  stat(CV, 'freeTextLayoutCaches()V');
  assert.ok(vm.__canvasCachesFreedAt > 0);
  assert.ok(vm.__textLayoutCachesFreedAt > 0);

  // AudioDeviceInfo
  const AD = 'Landroid/media/AudioDeviceInfo;';
  const device = {
    type: 3,
    productName: 'Headset',
    address: 'addr',
    internalType: 7,
    channelIndexMasks: [1, 2],
    encapsulationModes: [2, 3],
    encapsulationMetadataTypes: [4],
    audioProfiles: ['a'],
    audioDescriptors: ['b'],
  };
  const adc = (key, args = []) => call(AD, key, device, args);
  const port = adc('getPort()Landroid/media/AudioDevicePort;');
  assert.equal(port.$peer.type, 3);
  assert.equal(port.$peer.name, 'Headset');
  assert.equal(adc('getInternalType()I'), 7);
  assert.deepEqual(Array.from(adc('getChannelIndexMasks()[I').$data), [1, 2]);
  assert.deepEqual(adc('getAudioProfiles()Ljava/util/List;').$peer.items, ['a']);
  assert.deepEqual(adc('getAudioDescriptors()Ljava/util/List;').$peer.items, ['b']);
  assert.deepEqual(Array.from(adc('getEncapsulationModes()[I').$data), [2, 3]);
  assert.deepEqual(Array.from(adc('getEncapsulationMetadataTypes()[I').$data), [4]);
  assert.throws(() => stat(AD, 'enforceValidAudioDeviceTypeOut(I)V', [99]));
  assert.throws(() => stat(AD, 'enforceValidAudioDeviceTypeIn(I)V', [-1]));
  stat(AD, 'enforceValidAudioDeviceTypeOut(I)V', [3]);
  assert.equal(stat(AD, 'convertDeviceTypeToInternalDevice(I)I', [2]), 0x2);
  assert.equal(stat(AD, 'convertDeviceTypeToInternalDevice(I)I', [3]), 0x4);
  assert.equal(stat(AD, 'convertDeviceTypeToInternalDevice(I)I', [9]), 0x1000);
  assert.equal(stat(AD, 'convertDeviceTypeToInternalInputDevice(I)I', [1]), 0x10);
  assert.equal(stat(AD, 'convertInternalDeviceToDeviceType(I)I', [0x1000]), 8);
  assert.equal(stat(AD, 'convertInternalDeviceToDeviceType(I)I', [0x10]), 1);
  assert.equal(stat(AD, 'convertInternalDeviceToDeviceType(I)I', [0]), 0);
}

/* 67. SystemClock / Log / CookieManager：时钟、WTF 日志与 Cookie 归档 */
{
  const SC = 'Landroid/os/SystemClock;';
  assert.equal(stat(SC, 'setCurrentTimeMillis(J)Z', [123456n]), true);
  assert.equal(vm.__currentTimeMillis, 123456n);
  assert.ok(stat(SC, 'uptimeNanos()J') > 0n);
  assert.ok(stat(SC, 'elapsedRealtimeNanos()J') >= 0n);
  assert.ok(stat(SC, 'currentThreadTimeMillis()J') >= 0n);
  assert.ok(stat(SC, 'currentThreadTimeMicro()J') > 0n);
  assert.ok(stat(SC, 'currentTimeMicro()J') > 0n);
  vm.__networkTimeMillis = 777n;
  assert.equal(stat(SC, 'currentNetworkTimeMillis()J'), 777n);
  assert.equal(stat(SC, 'uptimeClock()Ljava/time/Clock;').$peer.kind, 'uptime');
  assert.equal(stat(SC, 'elapsedRealtimeClock()Ljava/time/Clock;').$peer.kind, 'elapsedRealtime');
  assert.equal(stat(SC, 'currentNetworkTimeClock()Ljava/time/Clock;').$peer.kind, 'network');
  assert.equal(stat(SC, 'currentGnssTimeClock()Ljava/time/Clock;').$peer.kind, 'gnss');

  // Log
  const LG = 'Landroid/util/Log;';
  const logs = [];
  const originalLog = vm.log;
  vm.log = (level, tag, message) => logs.push([level, tag, message]);
  const throwable = { message: 'boom', stack: 'at x' };
  stat(LG, 'w(Ljava/lang/String;Ljava/lang/Throwable;)I', ['T', throwable]);
  assert.equal(logs[0][0], 'warn');
  assert.equal(logs[0][2], 'boom\nat x');
  assert.equal(stat(LG, 'getStackTraceString(Ljava/lang/Throwable;)Ljava/lang/String;', [throwable]), 'boom\nat x');
  assert.equal(stat(LG, 'println(ILjava/lang/String;Ljava/lang/String;)I', [4, 'T', 'm']), 0);
  assert.deepEqual(logs[1], ['info', 'T', 'm']);
  stat(LG, 'println_native(IILjava/lang/String;Ljava/lang/String;)I', [0, 6, 'T', 'e']);
  assert.deepEqual(logs[2], ['error', 'T', 'e']);
  stat(LG, 'logToRadioBuffer(ILjava/lang/String;Ljava/lang/String;)I', [5, 'T', 'radio']);
  assert.deepEqual(logs[3], ['warn', 'T', 'radio']);
  stat(LG, 'printlns(IILjava/lang/String;Ljava/lang/String;Ljava/lang/Throwable;)I', [0, 4, 'T', 'm', throwable]);
  assert.equal(logs[4][2], 'm\nboom\nat x');

  vm.registry.registerNative(new NativeClassDef('Ltest/WtfHandler;', {
    super: 'Ljava/lang/Object;',
    methods: {
      'onTerribleFailure(Ljava/lang/String;Ljava/lang/Throwable;Z)V': (self, [tag, error, system]) => {
        self.$received = { tag: tag, error, system };
      },
    },
  }));
  const wtfHandler = vm.allocateRawObject('Ltest/WtfHandler;');
  assert.equal(stat(LG, 'setWtfHandler(Landroid/util/Log$TerribleFailureHandler;)Landroid/util/Log$TerribleFailureHandler;', [wtfHandler]), null);
  assert.equal(stat(LG, 'wtf(Ljava/lang/String;Ljava/lang/String;Ljava/lang/Throwable;)I', ['T', 'bad', throwable]), 0);
  assert.equal(vm.__lastWtf.tag, 'T');
  assert.equal(vm.__lastWtf.message, 'bad');
  assert.equal(wtfHandler.$received.tag, 'T');
  assert.equal(stat(LG, 'wtf(Ljava/lang/String;Ljava/lang/String;)I', ['T', 'oops']), 0);
  assert.equal(stat(LG, 'wtf(Ljava/lang/String;Ljava/lang/Throwable;)I', ['T', throwable]), 0);
  assert.equal(stat(LG, 'wtfStack(Ljava/lang/String;Ljava/lang/String;)I', ['T', 'stack']), 0);
  assert.equal(stat(LG, 'setWtfHandler(Landroid/util/Log$TerribleFailureHandler;)Landroid/util/Log$TerribleFailureHandler;', [null]), wtfHandler);
  vm.log = originalLog;

  // CookieManager
  const CM = 'Landroid/webkit/CookieManager;';
  const cm = stat(CM, 'getInstance()Landroid/webkit/CookieManager;');
  const cmc = (key, args = []) => call(CM, key, cm.$peer, args);
  cmc('setCookie(Ljava/lang/String;Ljava/lang/String;)V', ['https://a.test/', 'x=1; y=2']);
  assert.equal(cmc('getCookie(Ljava/lang/String;Z)Ljava/lang/String;', ['https://a.test/']), 'x=1; y=2');
  assert.equal(cmc('getCookie(Landroid/net/WebAddress;)Ljava/lang/String;',
    [{ $peer: { $url: 'https://a.test/' } }]), 'x=1; y=2');
  assert.equal(cmc('hasCookies()Z'), 1);
  assert.equal(cmc('hasCookies(Z)Z', [true]), 1);
  cmc('removeSessionCookie()V');
  assert.equal(cmc('hasCookies()Z'), 0);
  cmc('setCookie(Ljava/lang/String;Ljava/lang/String;)V', ['https://b.test/', 'z=3']);
  cmc('removeAllCookie()V');
  assert.equal(cmc('hasCookies()Z'), 0);
  cm.$peer.cookies.set('https://empty.test/', new Map());
  cmc('removeExpiredCookie()V');
  assert.equal(cm.$peer.cookies.has('https://empty.test/'), false);
  assert.equal(stat(CM, 'allowFileSchemeCookies()Z'), 0);
  stat(CM, 'setAcceptFileSchemeCookies(Z)V', [true]);
  assert.equal(stat(CM, 'allowFileSchemeCookies()Z'), 1);
  assert.equal(cmc('allowFileSchemeCookiesImpl()Z'), 1);
  cmc('setAcceptFileSchemeCookiesImpl(Z)V', [false]);
  assert.equal(cmc('allowFileSchemeCookiesImpl()Z'), 0);
}

/* 68. PropertyValuesHolder / CameraCharacteristics / Settings：路径动画、相机元数据与系统服务器判定 */
{
  const PVH = 'Landroid/animation/PropertyValuesHolder;';
  const KF = 'Landroid/animation/Keyframe;';
  const path = { $peer: { commands: [
    { type: 'moveTo', x: 0, y: 0 },
    { type: 'lineTo', x: 2, y: 4 },
    { type: 'lineTo', x: 6, y: 8 },
  ] } };
  const multiInt = stat(PVH, 'ofMultiInt(Ljava/lang/String;Landroid/graphics/Path;)Landroid/animation/PropertyValuesHolder;', ['p', path]);
  assert.deepEqual(multiInt.$peer.values, [[2, 4], [6, 8]]);
  assert.equal(multiInt.$peer.valueType, 'multiInt');
  const multiFloat = stat(PVH, 'ofMultiFloat(Ljava/lang/String;Landroid/graphics/Path;)Landroid/animation/PropertyValuesHolder;', ['p', path]);
  assert.deepEqual(multiFloat.$peer.values, [[2, 4], [6, 8]]);
  assert.equal(multiFloat.$peer.valueType, 'multiFloat');
  const objectPath = stat(PVH, 'ofObject(Ljava/lang/String;Landroid/animation/TypeConverter;Landroid/graphics/Path;)Landroid/animation/PropertyValuesHolder;', ['p', null, path]);
  assert.equal(objectPath.$peer.values.length, 2);
  assert.equal(objectPath.$peer.path, path);
  const propertyPath = stat(PVH, 'ofObject(Landroid/util/Property;Landroid/animation/TypeConverter;Landroid/graphics/Path;)Landroid/animation/PropertyValuesHolder;',
    [{ $peer: { name: 'x' } }, null, path]);
  assert.equal(propertyPath.$peer.values.length, 2);
  const objects = vm.newArray('[Ljava/lang/Object;', 2, [1, 2]);
  const multiIntObjects = stat(PVH, 'ofMultiInt(Ljava/lang/String;Landroid/animation/TypeConverter;Landroid/animation/TypeEvaluator;[Ljava/lang/Object;)Landroid/animation/PropertyValuesHolder;',
    ['p', null, null, objects]);
  assert.deepEqual(multiIntObjects.$peer.values, [1, 2]);
  const k1 = stat(KF, 'ofFloat(FF)Landroid/animation/Keyframe;', [0, 1]);
  const k2 = stat(KF, 'ofFloat(FF)Landroid/animation/Keyframe;', [1, 2]);
  const frameArray = vm.newArray('[Landroid/animation/Keyframe;', 2, [k1, k2]);
  const multiFloatFrames = stat(PVH, 'ofMultiFloat(Ljava/lang/String;Landroid/animation/TypeConverter;Landroid/animation/TypeEvaluator;[Landroid/animation/Keyframe;)Landroid/animation/PropertyValuesHolder;',
    ['p', null, null, frameArray]);
  assert.equal(multiFloatFrames.$peer.keyframes.length, 2);
  assert.deepEqual(multiFloatFrames.$peer.values, [1, 2]);
  const multiIntFrames = stat(PVH, 'ofMultiInt(Ljava/lang/String;Landroid/animation/TypeConverter;Landroid/animation/TypeEvaluator;[Landroid/animation/Keyframe;)Landroid/animation/PropertyValuesHolder;',
    ['p', null, null, frameArray]);
  assert.equal(multiIntFrames.$peer.keyframes.length, 2);
  const objectProperty = stat(PVH, 'ofObject(Landroid/util/Property;Landroid/animation/TypeConverter;Landroid/animation/TypeEvaluator;[Ljava/lang/Object;)Landroid/animation/PropertyValuesHolder;',
    [{ $peer: { name: 'x' } }, null, null, objects]);
  assert.deepEqual(objectProperty.$peer.values, [1, 2]);
  const holder = vm.allocateRawObject(PVH);
  holder.$peer = { values: [], valueType: 'float', propertyName: 'alpha', vm };
  peerCall(PVH, 'setKeyframes([Landroid/animation/Keyframe;)V', holder, [frameArray]);
  assert.equal(holder.$peer.keyframes.length, 2);
  assert.deepEqual(holder.$peer.values, [1, 2]);
  const pvTarget = { $peer: {} };
  peerCall(PVH, 'getPropertyValues(Landroid/animation/PropertyValuesHolder$PropertyValues;)V', holder, [pvTarget]);
  assert.equal(pvTarget.$peer.propertyName, 'alpha');
  assert.deepEqual(pvTarget.$peer.values, [1, 2]);

  // CameraCharacteristics
  const CC = 'Landroid/hardware/camera2/CameraCharacteristics;';
  const cc = { id: '5', facing: 0 };
  call(CC, '<init>(Landroid/hardware/camera2/impl/CameraMetadataNative;)V', cc, [{ $peer: { id: '7' } }]);
  assert.equal(cc.id, '7');
  assert.equal(peerCall(CC, 'getNativeCopy()Landroid/hardware/camera2/impl/CameraMetadataNative;', cc).$peer.copiedFrom, '7');
  const lensKey = defOf(CC).staticFields.get('LENS_FACING:Landroid/hardware/camera2/CameraCharacteristics$Key;');
  assert.equal(peerCall(CC, 'getProtected(Landroid/hardware/camera2/CameraCharacteristics$Key;)Ljava/lang/Object;', cc, [lensKey]).$peer.value, 1);
  assert.equal(peerCall(CC, 'getKeyClass()Ljava/lang/Class;', cc).$peer.descriptor, 'Landroid/hardware/camera2/CameraCharacteristics$Key;');
  assert.equal(peerCall(CC, 'getKeysNeedingPermission()Ljava/util/List;', cc).$peer.items.length, 0);
  assert.equal(peerCall(CC, 'getRecommendedStreamConfigurationMap(I)Landroid/hardware/camera2/params/RecommendedStreamConfigurationMap;', cc, [2]).$peer.useCase, 2);
  assert.equal(peerCall(CC, 'getAvailableSessionKeys()Ljava/util/List;', cc).$peer.items.length, 2);
  assert.equal(peerCall(CC, 'getAvailablePhysicalCameraRequestKeys()Ljava/util/List;', cc).$peer.items.length, 0);
  assert.equal(peerCall(CC, 'getAvailableCaptureRequestKeys()Ljava/util/List;', cc).$peer.items.length, 15);
  assert.equal(peerCall(CC, 'getAvailableCaptureResultKeys()Ljava/util/List;', cc).$peer.items.length, 15);
  assert.equal(peerCall(CC, 'getPhysicalCameraIds()Ljava/util/Set;', cc).$peer.items.length, 0);

  // Settings 基类
  const ST = 'Landroid/provider/Settings;';
  assert.equal(stat(ST, 'isInSystemServer()Z'), 0);
  stat(ST, 'setInSystemServer()V');
  assert.equal(stat(ST, 'isInSystemServer()Z'), 1);
  assert.equal(stat(ST, 'canDrawOverlays(Landroid/content/Context;)Z', [null]), 1);
  assert.equal(stat(ST, 'isCallingPackageAllowedToWriteSettings(Landroid/content/Context;ILjava/lang/String;Z)Z', [null, 1000, 'pkg', true]), 1);
  assert.equal(stat(ST, 'checkAndNoteWriteSettingsOperation(Landroid/content/Context;ILjava/lang/String;Z)Z', [null, 1000, 'pkg', true]), 1);
  assert.deepEqual(vm.$lastWriteSettingsCheck, { uid: 1000, pkg: 'pkg', logging: true });
  stat(ST, 'checkAndNoteWriteSettingsOperation(Landroid/content/Context;ILjava/lang/String;Ljava/lang/String;Z)Z', [null, 1001, 'other', 'caller', false]);
  assert.deepEqual(vm.$lastWriteSettingsCheck, { uid: 1001, pkg: 'other', logging: false });
  assert.equal(stat(ST, 'isCallingPackageAllowedToDrawOverlays(Landroid/content/Context;ILjava/lang/String;Z)Z', [null, 1000, 'pkg', true]), 1);
  stat(ST, 'checkAndNoteDrawOverlaysOperation(Landroid/content/Context;ILjava/lang/String;Ljava/lang/String;Z)Z', [null, 1002, 'draw', 'caller', true]);
  assert.deepEqual(vm.$lastDrawOverlaysCheck, { uid: 1002, pkg: 'draw', logging: true });
  assert.equal(stat(ST, 'isCallingPackageAllowedToPerformAppOpsProtectedOperation(Landroid/content/Context;ILjava/lang/String;ZI[Ljava/lang/String;Z)Z',
    [null, 1000, 'pkg', false, intArray([]), true]), 1);
  const ops = vm.newArray('[Ljava/lang/String;', 1, ['OP_CAMERA']);
  assert.equal(stat(ST, 'isCallingPackageAllowedToPerformAppOpsProtectedOperation(Landroid/content/Context;ILjava/lang/String;Ljava/lang/String;ZI[Ljava/lang/String;Z)Z',
    [null, 1003, 'ops', 'caller', false, ops, true]), 1);
  assert.deepEqual(vm.$lastAppOpsCheck, { uid: 1003, pkg: 'ops', allowed: true });
  assert.equal(stat(ST, 'getPackageNameForUid(Landroid/content/Context;I)Ljava/lang/String;', [null, 1000]), 'android');
  vm.$uidPackages = new Map([[10777, 'com.example.uid']]);
  assert.equal(stat(ST, 'getPackageNameForUid(Landroid/content/Context;I)Ljava/lang/String;', [null, 10777]), 'com.example.uid');
}

/* 69. ValueAnimator / InputDevice / Trace：动画帧、输入设备元数据与 systrace 状态 */
{
  const VA = 'Landroid/animation/ValueAnimator;';
  assert.equal(stat(VA, 'getDurationScale()F'), 1);
  stat(VA, 'setDurationScale(F)V', [2.5]);
  assert.equal(stat(VA, 'getDurationScale()F'), 2.5);
  const anim = stat(VA, 'ofFloat([F)Landroid/animation/ValueAnimator;', [vm.newArray('[F', 2, [0, 1])]);
  assert.equal(peerCall(VA, 'canReverse()Z', anim), 1);
  peerCall(VA, 'overrideDurationScale(F)V', anim, [3]);
  assert.equal(anim.$peer.durationScaleOverride, 3);
  peerCall(VA, 'setAllowRunningAsynchronously(Z)V', anim, [true]);
  assert.equal(anim.$peer.allowRunningAsynchronously, true);
  const handler = { $peer: { vm } };
  peerCall(VA, 'setAnimationHandler(Landroid/animation/AnimationHandler;)V', anim, [handler]);
  assert.equal(peerCall(VA, 'getAnimationHandler()Landroid/animation/AnimationHandler;', anim), handler);
  peerCall(VA, 'setDuration(J)Landroid/animation/ValueAnimator;', anim, [200n]);
  peerCall(VA, 'commitAnimationFrame(J)V', anim, [100n]);
  assert.equal(anim.$peer.startTime, 100);
  assert.equal(anim.$peer.currentPlayTime, 0);
  peerCall(VA, 'commitAnimationFrame(J)V', anim, [150n]);
  assert.equal(anim.$peer.currentPlayTime, 50);
  anim.$peer.running = true;
  assert.equal(peerCall(VA, 'doAnimationFrame(J)Z', anim, [400n]), 0);
  assert.equal(anim.$peer.currentPlayTime, 300);
  vm.$animationRegistry = new Set([{}]);
  assert.equal(stat(VA, 'getCurrentAnimationsCount()I'), 1);

  // InputDevice
  const ID = 'Landroid/view/InputDevice;';
  const device = {};
  call(ID, '<init>(IIILjava/lang/String;IILjava/lang/String;ZIILandroid/view/KeyCharacterMap;ZZZZZ)V', device, [
    9, 3, 1, 'Keyboard', 1111, 2222, 'descriptor-9', true, 257, 2, null, true, true, true, true,
  ]);
  assert.equal(device.id, 9);
  assert.equal(device.generation, 3);
  const identifier = call(ID, 'getIdentifier()Landroid/hardware/input/InputDeviceIdentifier;', device).$peer;
  assert.deepEqual(identifier, { name: 'Keyboard', vendorId: 1111, productId: 2222, descriptor: 'descriptor-9', bus: 0 });
  assert.equal(call(ID, 'getGeneration()I', device), 3);
  assert.equal(call(ID, 'isFullKeyboard()Z', device), 1);
  assert.equal(call(ID, 'hasButtonUnderPad()Z', device), 1);
  assert.equal(call(ID, 'hasSensor()Z', device), 1);
  call(ID, 'disable()V', device);
  assert.equal(device.enabled, false);
  call(ID, 'enable()V', device);
  assert.equal(device.enabled, true);
  call(ID, 'setPointerType(I)V', device, [2]);
  assert.equal(device.pointerType, 2);
  const pointerIcon = { $peer: { kind: 'arrow' } };
  call(ID, 'setCustomPointerIcon(Landroid/view/PointerIcon;)V', device, [pointerIcon]);
  assert.equal(device.customPointerIcon, pointerIcon);

  // Trace
  const TR = 'Landroid/os/Trace;';
  vm.$trace = undefined;
  assert.equal(stat(TR, 'isEnabled()Z'), 0);
  stat(TR, 'setTracingEnabled(ZI)V', [true, 4096]);
  assert.equal(stat(TR, 'isEnabled()Z'), 1);
  assert.equal(stat(TR, 'isTagEnabled(J)Z', [4096n]), 0);
  stat(TR, 'setAppTracingAllowed(Z)V', [true]);
  assert.equal(stat(TR, 'isTagEnabled(J)Z', [4096n]), 1);
  assert.equal(stat(TR, 'isTagEnabled(J)Z', [8192n]), 1);
  stat(TR, 'traceBegin(JLjava/lang/String;)V', [1n, 'outer']);
  stat(TR, 'traceBegin(JLjava/lang/String;)V', [1n, 'inner']);
  assert.equal(vm.$trace.sections.length, 2);
  stat(TR, 'traceEnd(J)V', [1n]);
  assert.equal(vm.$trace.sections.length, 1);
  stat(TR, 'beginSection(Ljava/lang/String;)V', ['section']);
  assert.equal(vm.$trace.sections[1].name, 'section');
  stat(TR, 'endSection()V');
  assert.equal(vm.$trace.sections.length, 1);
  stat(TR, 'asyncTraceBegin(JLjava/lang/String;I)V', [1n, 'async', 5]);
  assert.equal(vm.$trace.async.get(5), 'async');
  stat(TR, 'asyncTraceEnd(JLjava/lang/String;I)V', [1n, 'async', 5]);
  assert.equal(vm.$trace.async.has(5), false);
  stat(TR, 'beginAsyncSection(Ljava/lang/String;I)V', ['a2', 6]);
  assert.equal(vm.$trace.async.get(6), 'a2');
  stat(TR, 'endAsyncSection(Ljava/lang/String;I)V', ['a2', 6]);
  assert.equal(vm.$trace.async.has(6), false);
  stat(TR, 'setCounter(Ljava/lang/String;J)V', ['long', 5n]);
  assert.equal(vm.$trace.counters.get('long'), 5);
  stat(TR, 'traceCounter(JLjava/lang/String;I)V', [1n, 'counter', 9]);
  assert.equal(vm.$trace.counters.get('counter'), 9);
  stat(TR, 'setCounter(Ljava/lang/String;I)V', ['int', 3]);
  assert.equal(vm.$trace.counters.get('int'), 3);
}

/* 70. AutoCompleteTextView / TimePicker / NinePatchDrawable：下拉参数、时间选择与九宫格绘制 */
{
  const AC = 'Landroid/widget/AutoCompleteTextView;';
  const ac = { vm, count: 0 };
  call(AC, 'setDropDownAnimationStyle(I)V', ac, [3]);
  assert.equal(call(AC, 'getDropDownAnimationStyle()I', ac), 3);
  assert.equal(call(AC, 'isDropDownAlwaysVisible()Z', ac), 0);
  call(AC, 'setDropDownAlwaysVisible(Z)V', ac, [true]);
  assert.equal(call(AC, 'isDropDownAlwaysVisible()Z', ac), 1);
  assert.equal(call(AC, 'isDropDownDismissedOnCompletion()Z', ac), 1);
  call(AC, 'setDropDownDismissedOnCompletion(Z)V', ac, [false]);
  assert.equal(call(AC, 'isDropDownDismissedOnCompletion()Z', ac), 0);
  call(AC, 'showDropDownAfterLayout()V', ac);
  assert.equal(ac.dropDownAfterLayout, false);
  call(AC, 'ensureImeVisible(Z)V', ac, [true]);
  assert.equal(ac.imeVisible, true);
  assert.equal(call(AC, 'isInputMethodNotNeeded()Z', ac), 0);
  call(AC, 'setInputMethodMode(I)V', ac, [2]);
  assert.equal(call(AC, 'isInputMethodNotNeeded()Z', ac), 1);
  call(AC, 'setForceIgnoreOutsideTouch(Z)V', ac, [true]);
  assert.equal(ac.forceIgnoreOutsideTouch, true);

  // TimePicker
  const TP = 'Landroid/widget/TimePicker;';
  const tp = { vm, view: new View(null), hour: 0, minute: 0, mode: 0, is24Hour: false };
  assert.equal(call(TP, 'getMode()I', tp), 0);
  call(TP, 'setHour(I)V', tp, [14]);
  assert.equal(call(TP, 'getHour()I', tp), 14);
  assert.equal(tp.view.hour, 14);
  call(TP, 'setMinute(I)V', tp, [75]);
  assert.equal(call(TP, 'getMinute()I', tp), 15);
  assert.equal(tp.view.minute, 15);
  assert.equal(call(TP, 'validateInput()Z', tp), 0);
  call(TP, 'setHour(I)V', tp, [12]);
  assert.equal(call(TP, 'validateInput()Z', tp), 1);
  call(TP, 'setIs24HourView(Ljava/lang/Boolean;)V', tp, [true]);
  call(TP, 'setHour(I)V', tp, [23]);
  assert.equal(call(TP, 'validateInput()Z', tp), 1);
  assert.equal(call(TP, 'getHourView()Landroid/view/View;', tp).$view, tp.hourView);
  assert.equal(call(TP, 'getMinuteView()Landroid/view/View;', tp).$view, tp.minuteView);
  assert.equal(call(TP, 'getAmView()Landroid/view/View;', tp).$view, tp.amView);
  assert.equal(call(TP, 'getPmView()Landroid/view/View;', tp).$view, tp.pmView);
  assert.equal(call(TP, 'getHourView()Landroid/view/View;', tp).$view.$role, 'hourView');

  // NinePatchDrawable
  const NP = 'Landroid/graphics/drawable/NinePatchDrawable;';
  const bitmap = { image: { width: 30, height: 40 } };
  const padding = { $peer: { left: 1, top: 2, right: 3, bottom: 4 } };
  const chunk = vm.newArray('[B', 3, [1, 2, 3]);
  const np = {};
  call(NP, '<init>(Landroid/graphics/Bitmap;[BLandroid/graphics/Rect;Ljava/lang/String;)V', np, [bitmap, chunk, padding, 'np']);
  assert.equal(np.image.width, 30);
  assert.equal(np.chunk.length, 3);
  assert.equal(np.srcName, 'np');
  assert.equal(np.paddingRect, padding);
  assert.equal(call(NP, 'getIntrinsicWidth()I', np), 30);
  assert.equal(call(NP, 'getIntrinsicHeight()I', np), 40);
  call(NP, 'setTargetDensity(I)V', np, [480]);
  assert.equal(np.targetDensity, 480);
  call(NP, 'setTargetDensity(Landroid/graphics/Canvas;)V', np, [{ $peer: { density: 420 } }]);
  assert.equal(np.targetDensity, 420);
  call(NP, 'setTargetDensity(Landroid/util/DisplayMetrics;)V', np, [{ $peer: { densityDpi: 320 } }]);
  assert.equal(np.targetDensity, 320);
  const paint = call(NP, 'getPaint()Landroid/graphics/Paint;', np);
  assert.equal(paint.$peer.antiAlias, true);
  assert.equal(call(NP, 'getPaint()Landroid/graphics/Paint;', np), paint);
  np.mutated = true;
  call(NP, 'clearMutated()V', np);
  assert.equal(np.mutated, false);
  assert.equal(np.chunk, null);

  const ninePatch = { $peer: { image: { width: 5, height: 6 }, padding } };
  const np2 = {};
  call(NP, '<init>(Landroid/content/res/Resources;Landroid/graphics/NinePatch;)V', np2, [null, ninePatch]);
  assert.equal(np2.image.width, 5);
  assert.equal(np2.ninePatch, ninePatch.$peer);
  assert.equal(np2.paddingRect, padding);
  const np3 = {};
  call(NP, '<init>(Landroid/content/res/Resources;Landroid/graphics/Bitmap;[BLandroid/graphics/Rect;Landroid/graphics/Rect;Ljava/lang/String;)V',
    np3, [null, bitmap, chunk, padding, { $peer: { left: 0 } }, 'six']);
  assert.equal(np3.image.height, 40);
  assert.equal(np3.layoutBounds.$peer.left, 0);
  assert.equal(np3.srcName, 'six');
}

/* 71. LinkMovementMethod / LongSparseArray / Looper：链接导航、稀疏长整型表与主循环状态 */
{
  const LM = 'Landroid/text/method/LinkMovementMethod;';
  const lm = {};
  assert.equal(call(LM, 'canSelectArbitrarily()Z', lm), 1);
  let clicked = null;
  const spannable = {
    $peer: {
      spans: [
        { span: { $peer: { url: 'u1', onClick: () => { clicked = 'u1'; } } }, start: 0, end: 3 },
        { span: { $peer: { url: 'u2' } }, start: 5, end: 8 },
      ],
      linkSelection: -1,
    },
  };
  call(LM, 'initialize(Landroid/widget/TextView;Landroid/text/Spannable;)V', lm, [null, spannable]);
  assert.equal(spannable.$peer.linkSelection, -1);
  assert.equal(call(LM, 'right(Landroid/widget/TextView;Landroid/text/Spannable;)Z', lm, [null, spannable]), 1);
  assert.equal(spannable.$peer.linkSelection, 0);
  assert.equal(spannable.$peer.selectionStart, 0);
  assert.equal(call(LM, 'right(Landroid/widget/TextView;Landroid/text/Spannable;)Z', lm, [null, spannable]), 1);
  assert.equal(spannable.$peer.linkSelection, 1);
  assert.equal(spannable.$peer.selectionStart, 5);
  call(LM, 'right(Landroid/widget/TextView;Landroid/text/Spannable;)Z', lm, [null, spannable]);
  assert.equal(spannable.$peer.linkSelection, 1);
  assert.equal(call(LM, 'left(Landroid/widget/TextView;Landroid/text/Spannable;)Z', lm, [null, spannable]), 1);
  assert.equal(spannable.$peer.linkSelection, 0);
  assert.equal(call(LM, 'up(Landroid/widget/TextView;Landroid/text/Spannable;)Z', lm, [null, spannable]), 0);
  assert.equal(call(LM, 'down(Landroid/widget/TextView;Landroid/text/Spannable;)Z', lm, [null, spannable]), 0);
  const enter = { $peer: { action: 0, repeatCount: 0 } };
  assert.equal(call(LM, 'handleMovementKey(Landroid/widget/TextView;Landroid/text/Spannable;IILandroid/view/KeyEvent;)Z',
    lm, [null, spannable, 66, 0, enter]), 1);
  assert.equal(clicked, 'u1');
  assert.equal(call(LM, 'handleMovementKey(Landroid/widget/TextView;Landroid/text/Spannable;IILandroid/view/KeyEvent;)Z',
    lm, [null, spannable, 19, 0, enter]), 0);
  assert.equal(call(LM, 'onTouchEvent(Landroid/widget/TextView;Landroid/text/Spannable;Landroid/view/MotionEvent;)Z',
    lm, [null, spannable, { $peer: { action: 0 } }]), 1);
  call(LM, 'onTakeFocus(Landroid/widget/TextView;Landroid/text/Spannable;I)V', lm, [null, spannable, 1]);
  assert.equal(spannable.$peer.linkSelection, -1);

  // LongSparseArray
  const LSA = 'Landroid/util/LongSparseArray;';
  const arr = { entries: new Map(), initialCapacity: 0 };
  call(LSA, '<init>(I)V', arr, [4]);
  assert.equal(arr.initialCapacity, 4);
  call(LSA, 'put(JLjava/lang/Object;)V', arr, [1n, 'a']);
  call(LSA, 'append(JLjava/lang/Object;)V', arr, [9n, 'z']);
  call(LSA, 'put(JLjava/lang/Object;)V', arr, [2n, 'b']);
  assert.equal(call(LSA, 'get(JLjava/lang/Object;)Ljava/lang/Object;', arr, [9n, null]), 'z');
  assert.equal(call(LSA, 'get(JLjava/lang/Object;)Ljava/lang/Object;', arr, [5n, 'fallback']), 'fallback');
  const clone = call(LSA, 'clone()Landroid/util/LongSparseArray;', arr);
  assert.equal(clone.$peer.entries.size, 3);
  clone.$peer.entries.set(1, 'changed');
  assert.equal(arr.entries.get(1), 'a');
  assert.equal(call(LSA, 'indexOfValue(Ljava/lang/Object;)I', arr, ['b']), 1);
  assert.equal(call(LSA, 'indexOfValueByValue(Ljava/lang/Object;)I', arr, ['z']), 2);
  call(LSA, 'setValueAt(ILjava/lang/Object;)V', arr, [0, 'A']);
  assert.equal(call(LSA, 'valueAt(I)Ljava/lang/Object;', arr, [0]), 'A');
  assert.equal(call(LSA, 'keyAt(I)J', arr, [0]), 1n);
  call(LSA, 'removeIf(Lcom/android/internal/util/function/LongObjPredicate;)V', arr, [(key, value) => value === 'b']);
  assert.equal(arr.entries.has(2), false);
  call(LSA, 'removeAt(I)V', arr, [0]);
  assert.equal(arr.entries.size, 1);
  assert.equal(call(LSA, 'size()I', arr), 1);

  // Looper
  const LO = 'Landroid/os/Looper;';
  vm.mainLooper = null;
  vm.messageQueue = null;
  stat(LO, 'prepareMainLooper()V');
  const mainLooper = stat(LO, 'getMainLooper()Landroid/os/Looper;');
  assert.equal(vm.mainLooper, mainLooper);
  assert.equal(stat(LO, 'myQueue()Landroid/os/MessageQueue;'), mainLooper.$peer.queue);
  const observer = { $peer: { kind: 'observer' } };
  stat(LO, 'setObserver(Landroid/os/Looper$Observer;)V', [observer]);
  assert.equal(vm.$looperObserver, observer);
  const looper = { vm, queue: { tasks: new Set(['task']) } };
  const printer = { $peer: { println: () => {} } };
  call(LO, 'setMessageLogging(Landroid/util/Printer;)V', looper, [printer]);
  assert.equal(looper.messageLogging, printer);
  call(LO, 'setTraceTag(J)V', looper, [7n]);
  assert.equal(looper.traceTag, 7);
  call(LO, 'setSlowLogThresholdMs(JJ)V', looper, [10n, 20n]);
  assert.equal(looper.slowDispatchThresholdMs, 10);
  assert.equal(looper.slowDeliveryThresholdMs, 20);
  const lines = [];
  call(LO, 'dump(Landroid/util/Printer;Ljava/lang/String;)V', looper, [{ $peer: { println: (line) => lines.push(line) } }, '> ']);
  assert.equal(lines.length, 1);
  assert.match(lines[0], /Looper\{queueSize=1/);
  call(LO, 'dump(Landroid/util/Printer;Ljava/lang/String;Landroid/os/Handler;)V', looper, [{ $peer: { println: (line) => lines.push(line) } }, '', null]);
  assert.equal(lines.length, 2);
  const proto = { $peer: {} };
  call(LO, 'dumpDebug(Landroid/util/proto/ProtoOutputStream;J)V', looper, [proto, 123n]);
  assert.equal(looper.lastProtoToken, 123);
  assert.equal(proto.$peer.written[0].fieldId, 123);
}

/* 72. MarginLayoutParams / Location / Shader：相对边距、定位完整性与着色器句柄 */
{
  const MLP = 'Landroid/view/ViewGroup$MarginLayoutParams;';
  const margin = { object: { $layoutParams: { width: -2, height: -2, leftMargin: 0, topMargin: 0, rightMargin: 0, bottomMargin: 0 } } };
  call(MLP, 'setMargins(IIII)V', margin, [1, 2, 3, 4]);
  assert.equal(margin.object.$layoutParams.leftMargin, 1);
  call(MLP, 'setMarginsRelative(IIII)V', margin, [5, 6, 7, 8]);
  assert.equal(call(MLP, 'isMarginRelative()Z', margin), 1);
  assert.equal(margin.object.$layoutParams.startMargin, 5);
  call(MLP, 'setLayoutDirection(I)V', margin, [1]);
  assert.equal(call(MLP, 'getLayoutDirection()I', margin), 1);
  call(MLP, 'resolveLayoutDirection(I)V', margin, [1]);
  assert.equal(margin.object.$layoutParams.leftMargin, 7);
  assert.equal(margin.object.$layoutParams.rightMargin, 5);
  assert.equal(call(MLP, 'isLayoutRtl()Z', margin), 1);
  call(MLP, 'resolveLayoutDirection(I)V', margin, [0]);
  assert.equal(margin.object.$layoutParams.leftMargin, 5);
  assert.equal(call(MLP, 'isLayoutRtl()Z', margin), 0);
  call(MLP, 'copyMarginsFrom(Landroid/view/ViewGroup$MarginLayoutParams;)V', margin,
    [{ object: { $layoutParams: { leftMargin: 10, topMargin: 11, rightMargin: 12, bottomMargin: 13 } } }]);
  assert.equal(margin.object.$layoutParams.leftMargin, 10);
  assert.equal(margin.object.$layoutParams.bottomMargin, 13);
  const encoder = { $peer: {} };
  call(MLP, 'encodeProperties(Landroid/view/ViewHierarchyEncoder;)V', margin, [encoder]);
  assert.equal(encoder.$peer.properties['layout:leftMargin'], 10);
  call(MLP, 'onDebugDraw(Landroid/view/View;Landroid/graphics/Canvas;Landroid/graphics/Paint;)V', margin, [null, null, null]);

  // Location
  const LOC = 'Landroid/location/Location;';
  const loc = { provider: 'gps', latitude: 1, longitude: 2 };
  loc.elapsedNanos = 5_000_000;
  assert.equal(call(LOC, 'getElapsedRealtimeMillis()J', loc), 5n);
  assert.equal(call(LOC, 'getElapsedRealtimeAgeMillis(J)J', loc, [100n]), 95n);
  assert.ok(call(LOC, 'getElapsedRealtimeAgeMillis()J', loc) >= BigInt(0));
  assert.equal(call(LOC, 'isComplete()Z', loc), 0);
  call(LOC, 'makeComplete()V', loc);
  assert.equal(call(LOC, 'isComplete()Z', loc), 1);
  assert.equal(call(LOC, 'hasVerticalAccuracy()Z', loc), 1);
  assert.equal(call(LOC, 'hasSpeedAccuracy()Z', loc), 1);
  assert.equal(call(LOC, 'hasBearingAccuracy()Z', loc), 1);
  call(LOC, 'removeVerticalAccuracy()V', loc);
  call(LOC, 'removeSpeedAccuracy()V', loc);
  call(LOC, 'removeBearingAccuracy()V', loc);
  assert.equal(call(LOC, 'hasVerticalAccuracy()Z', loc), 0);
  assert.equal(call(LOC, 'hasSpeedAccuracy()Z', loc), 0);
  assert.equal(call(LOC, 'hasBearingAccuracy()Z', loc), 0);
  call(LOC, 'setIsFromMockProvider(Z)V', loc, [true]);
  assert.equal(call(LOC, 'isFromMockProvider()Z', loc), 1);

  // Shader
  const SH = 'Landroid/graphics/Shader;';
  const shader = {};
  const colorSpace = { $peer: { name: 'sRGB' } };
  call(SH, '<init>(Landroid/graphics/ColorSpace;)V', shader, [colorSpace]);
  assert.equal(call(SH, 'colorSpace()Landroid/graphics/ColorSpace;', shader), colorSpace);
  vm.$shaderNativeIds = 0;
  assert.equal(call(SH, 'getNativeInstance()J', shader), 1n);
  assert.equal(call(SH, 'getNativeInstance()J', shader), 1n);
  assert.equal(call(SH, 'getNativeInstance(Z)J', shader, [true]), 2n);
  assert.equal(call(SH, 'shouldDiscardNativeInstance(Z)Z', shader, [false]), 0);
  call(SH, 'discardNativeInstance()V', shader);
  assert.equal(shader.nativeInstance, 0n);
  assert.equal(call(SH, 'shouldDiscardNativeInstance(Z)Z', shader, [false]), 1);
  assert.equal(call(SH, 'createNativeInstance(JZ)J', shader, [99n, false]), 3n);
  assert.equal(shader.nativeContextHandle, 99);
  const converted = stat(SH, 'convertColors([I)[J', [intArray([0xffff0000, 0xff00ff00])]);
  assert.deepEqual(converted.$data, [4294901760n, 4278255360n]);
  assert.equal(stat(SH, 'detectColorSpace([J)Landroid/graphics/ColorSpace;', [converted]).$peer.name, 'sRGB');
}

/* 73. ContentResolver / BluetoothManager / MessageQueue / ViewTreeObserver / ViewAnimator */
{
  // ContentResolver：构造、provider 注册表与失联/无响应标记
  const CR = 'Landroid/content/ContentResolver;';
  const context = { $peer: { packageName: 'com.example.app' } };
  const resolver = { vm };
  call(CR, '<init>(Landroid/content/Context;)V', resolver, [context]);
  assert.equal(resolver.context, context);
  const target = { $peer: { kind: 'content-interface' } };
  call(CR, '<init>(Landroid/content/Context;Landroid/content/ContentInterface;)V', resolver, [context, target]);
  assert.equal(resolver.target, target);
  const provider = { $peer: { authority: 'com.example.provider' } };
  vm.$contentProviders = new Map([['com.example.provider', provider]]);
  assert.equal(call(CR, 'acquireProvider(Landroid/content/Context;Ljava/lang/String;)Landroid/content/IContentProvider;',
    resolver, [context, 'com.example.provider']), provider);
  assert.equal(call(CR, 'acquireExistingProvider(Landroid/content/Context;Ljava/lang/String;)Landroid/content/IContentProvider;',
    resolver, [context, 'com.example.provider']), provider);
  assert.equal(call(CR, 'acquireProvider(Landroid/content/Context;Ljava/lang/String;)Landroid/content/IContentProvider;',
    resolver, [context, 'com.example.missing']), null);
  assert.equal(call(CR, 'releaseProvider(Landroid/content/IContentProvider;)Z', resolver, [provider]), 1);
  assert.equal(vm.$contentProviders.size, 0);
  assert.equal(call(CR, 'releaseProvider(Landroid/content/IContentProvider;)Z', resolver, [provider]), 0);
  const unstableProvider = { $peer: { authority: 'com.example.unstable' } };
  vm.$unstableContentProviders = new Map([['com.example.unstable', unstableProvider]]);
  assert.equal(call(CR, 'acquireUnstableProvider(Landroid/content/Context;Ljava/lang/String;)Landroid/content/IContentProvider;',
    resolver, [context, 'com.example.unstable']), unstableProvider);
  assert.equal(call(CR, 'releaseUnstableProvider(Landroid/content/IContentProvider;)Z', resolver, [unstableProvider]), 1);
  vm.$unstableContentProviders.set('com.example.unstable', unstableProvider);
  call(CR, 'unstableProviderDied(Landroid/content/IContentProvider;)V', resolver, [unstableProvider]);
  assert.equal(unstableProvider.$peer.dead, true);
  assert.equal(vm.$unstableContentProviders.has('com.example.unstable'), false);
  const anrProvider = { $peer: {} };
  call(CR, 'appNotRespondingViaProvider(Landroid/content/IContentProvider;)V', resolver, [anrProvider]);
  assert.equal(anrProvider.$peer.anr, true);

  // BluetoothManager：归属来源解析、无适配器时的连接状态与 GATT 打开
  const BM = 'Landroid/bluetooth/BluetoothManager;';
  const btContext = { $peer: { packageName: 'com.example.bt', uid: 10123 } };
  const manager = { vm };
  call(BM, '<init>(Landroid/content/Context;)V', manager, [btContext]);
  assert.equal(manager.context, btContext);
  const source = stat(BM, 'resolveAttributionSource(Landroid/content/Context;)Landroid/content/AttributionSource;', [btContext]);
  assert.equal(source.$peer.packageName, 'com.example.bt');
  assert.equal(source.$peer.uid, 10123);
  assert.equal(call(BM, 'getConnectionState(Landroid/bluetooth/BluetoothDevice;I)I', manager, [{ $peer: {} }, 2]), 0);
  assert.throws(
    () => call(BM, 'getConnectionState(Landroid/bluetooth/BluetoothDevice;I)I', manager, [null, 2]),
    /BluetoothDevice is null/
  );
  const matching = call(BM, 'getDevicesMatchingConnectionStates(I[I)Ljava/util/List;', manager, [0, intArray([0, 2])]);
  assert.equal(matching.$peer.items.length, 0);
  assert.equal(call(BM, 'getConnectedDevices(I)Ljava/util/List;', manager, [0]).$peer.items.length, 0);
  const gattCallback = { $peer: {} };
  assert.equal(call(BM, 'openGattServer(Landroid/content/Context;Landroid/bluetooth/BluetoothGattServerCallback;)Landroid/bluetooth/BluetoothGattServer;',
    manager, [btContext, gattCallback]), null);
  assert.equal(call(BM, 'openGattServer(Landroid/content/Context;Landroid/bluetooth/BluetoothGattServerCallback;IZ)Landroid/bluetooth/BluetoothGattServer;',
    manager, [btContext, gattCallback, 2, true]), null);
  assert.throws(
    () => call(BM, 'openGattServer(Landroid/content/Context;Landroid/bluetooth/BluetoothGattServerCallback;I)Landroid/bluetooth/BluetoothGattServer;',
      manager, [null, gattCallback, 0]),
    /null parameter/
  );

  // MessageQueue：空闲回调、文件描述符监听、同步屏障与轮询状态
  const MQ = 'Landroid/os/MessageQueue;';
  const queue = new MessageQueue(vm);
  const idleHandler = { $peer: { kind: 'idle' } };
  queue.addIdleHandler(idleHandler);
  assert.equal(queue.$queueState.idleHandlers.has(idleHandler), true);
  queue.removeIdleHandler(idleHandler);
  assert.equal(queue.$queueState.idleHandlers.size, 0);
  const fd = { $peer: { fd: 7 } };
  const fdListener = { $peer: { kind: 'fd' } };
  queue.addOnFileDescriptorEventListener(fd, 2, fdListener);
  assert.equal(queue.$queueState.fdListeners.get(fd).events, 2);
  assert.equal(queue.$queueState.fdListeners.get(fd).listener, fdListener);
  queue.removeOnFileDescriptorEventListener(fd);
  assert.equal(queue.$queueState.fdListeners.size, 0);
  const firstBarrier = queue.postSyncBarrier();
  const secondBarrier = queue.postSyncBarrier();
  assert.equal(secondBarrier, firstBarrier + 1);
  assert.equal(queue.$queueState.syncBarriers.size, 2);
  queue.removeSyncBarrier(firstBarrier);
  assert.equal(queue.$queueState.syncBarriers.size, 1);
  assert.throws(() => queue.removeSyncBarrier(9999), /invalid barrier token/);
  assert.equal(queue.isPolling(), false);
  queue.finalize();
  assert.equal(queue.$queueState.disposed, 1);
  const mqPeer = { vm, tasks: new Set() };
  call(MQ, 'addIdleHandler(Landroid/os/MessageQueue$IdleHandler;)V', mqPeer, [idleHandler]);
  assert.equal(mqPeer.$queueState.idleHandlers.has(idleHandler), true);
  call(MQ, 'removeIdleHandler(Landroid/os/MessageQueue$IdleHandler;)V', mqPeer, [idleHandler]);
  assert.equal(mqPeer.$queueState.idleHandlers.size, 0);
  const barrierToken = call(MQ, 'postSyncBarrier()I', mqPeer);
  assert.equal(barrierToken > 0, true);
  call(MQ, 'removeSyncBarrier(I)V', mqPeer, [barrierToken]);
  assert.equal(mqPeer.$queueState.syncBarriers.size, 0);
  assert.equal(call(MQ, 'isIdle()Z', mqPeer), 1);
  assert.equal(call(MQ, 'isPolling()Z', mqPeer), 0);

  // ViewTreeObserver：窗口显示 / 进入动画完成 / 内部 insets 监听
  const VTO = 'Landroid/view/ViewTreeObserver;';
  const listenerDef = new NativeClassDef('Lcom/example/StateListener;', {
    methods: {
      'onWindowShown()V': (self) => { self.windowShown = (self.windowShown || 0) + 1; },
      'onEnterAnimationComplete()V': (self) => { self.animationComplete = (self.animationComplete || 0) + 1; },
    },
  });
  vm.registry.registerNative(listenerDef);
  const vto = new (defOf(VTO).ctor)();
  const listener = vm.allocateRawObject('Lcom/example/StateListener;');
  call(VTO, 'addOnWindowShownListener(Landroid/view/ViewTreeObserver$OnWindowShownListener;)V', vto, [listener]);
  call(VTO, 'addOnEnterAnimationCompleteListener(Landroid/view/ViewTreeObserver$OnEnterAnimationCompleteListener;)V', vto, [listener]);
  call(VTO, 'dispatchOnWindowShown()V', vto);
  call(VTO, 'dispatchOnEnterAnimationComplete()V', vto);
  assert.equal(listener.windowShown, 1);
  assert.equal(listener.animationComplete, 1);
  vto.alive = false;
  call(VTO, 'dispatchOnWindowShown()V', vto);
  assert.equal(listener.windowShown, 1);
  vto.alive = true;
  call(VTO, 'removeOnWindowShownListener(Landroid/view/ViewTreeObserver$OnWindowShownListener;)V', vto, [listener]);
  call(VTO, 'removeOnEnterAnimationCompleteListener(Landroid/view/ViewTreeObserver$OnEnterAnimationCompleteListener;)V', vto, [listener]);
  call(VTO, 'dispatchOnWindowShown()V', vto);
  call(VTO, 'dispatchOnEnterAnimationComplete()V', vto);
  assert.equal(listener.windowShown, 1);
  assert.equal(listener.animationComplete, 1);
  const insetsListener = { $peer: {} };
  call(VTO, 'addOnComputeInternalInsetsListener(Landroid/view/ViewTreeObserver$OnComputeInternalInsetsListener;)V', vto, [insetsListener]);
  assert.equal(vto.onComputeInternalInsetsListeners.length, 1);
  call(VTO, 'removeOnComputeInternalInsetsListener(Landroid/view/ViewTreeObserver$OnComputeInternalInsetsListener;)V', vto, [insetsListener]);
  assert.equal(vto.onComputeInternalInsetsListeners.length, 0);

  // ViewAnimator：进入/退出动画与首帧动画开关
  const VA = 'Landroid/widget/ViewAnimator;';
  const animator = new (defOf(VA).ctor)(vm, vm.allocateRawObject(VA));
  assert.equal(call(VA, 'getInAnimation()Landroid/view/animation/Animation;', animator), null);
  const inAnimation = { $peer: { kind: 'in' } };
  const outAnimation = { $peer: { kind: 'out' } };
  call(VA, 'setInAnimation(Landroid/view/animation/Animation;)V', animator, [inAnimation]);
  call(VA, 'setOutAnimation(Landroid/view/animation/Animation;)V', animator, [outAnimation]);
  assert.equal(call(VA, 'getInAnimation()Landroid/view/animation/Animation;', animator), inAnimation);
  assert.equal(call(VA, 'getOutAnimation()Landroid/view/animation/Animation;', animator), outAnimation);
  assert.equal(call(VA, 'getAnimateFirstView()Z', animator), 1);
  call(VA, 'setAnimateFirstView(Z)V', animator, [false]);
  assert.equal(call(VA, 'getAnimateFirstView()Z', animator), 0);
  call(VA, 'setInAnimation(Landroid/content/Context;I)V', animator, [{ $peer: {} }, 0x7f040001]);
  call(VA, 'setOutAnimation(Landroid/content/Context;I)V', animator, [{ $peer: {} }, 0x7f040002]);
  assert.equal(call(VA, 'getInAnimation()Landroid/view/animation/Animation;', animator).$peer.resourceId, 0x7f040001);
  assert.equal(call(VA, 'getOutAnimation()Landroid/view/animation/Animation;', animator).$peer.resourceId, 0x7f040002);
}

/* 74. GestureDetector / Build / AnimatedVectorDrawable / Uri / Insets / MediaCodecInfo */
{
  // GestureDetector：构造函数变体、长按开关、双击/上下文点击监听与手写笔触发
  const GD = 'Landroid/view/GestureDetector;';
  const gd = new (defOf(GD).ctor)(vm, vm.allocateRawObject(GD));
  const gestureListener = { $peer: {} };
  call(GD, '<init>(Landroid/content/Context;Landroid/view/GestureDetector$OnGestureListener;Landroid/os/Handler;Z)V',
    gd, [null, gestureListener, null, true]);
  assert.equal(gd.object.$listener, gestureListener);
  assert.equal(gd.object.$ignoreMultitouch, true);
  assert.equal(call(GD, 'isLongpressEnabled()Z', gd), 1);
  call(GD, 'setIsLongpressEnabled(Z)V', gd, [false]);
  assert.equal(call(GD, 'isLongpressEnabled()Z', gd), 0);
  call(GD, 'setIsLongpressEnabled(Z)V', gd, [true]);
  assert.equal(call(GD, 'isLongpressEnabled()Z', gd), 1);
  const doubleTap = { $peer: {} };
  call(GD, 'setOnDoubleTapListener(Landroid/view/GestureDetector$OnDoubleTapListener;)V', gd, [doubleTap]);
  assert.equal(gd.object.$doubleTapListener, doubleTap);
  const contextListenerDef = new NativeClassDef('Lcom/example/ContextClickListener;', {
    methods: {
      'onContextClick(Landroid/view/MotionEvent;)Z': (self) => {
        self.clicks = (self.clicks || 0) + 1;
        return 1;
      },
    },
  });
  vm.registry.registerNative(contextListenerDef);
  const contextClickListener = vm.allocateRawObject('Lcom/example/ContextClickListener;');
  call(GD, 'setContextClickListener(Landroid/view/GestureDetector$OnContextClickListener;)V', gd, [contextClickListener]);
  assert.equal(gd.object.$contextClickListener, contextClickListener);
  assert.equal(call(GD, 'onGenericMotionEvent(Landroid/view/MotionEvent;)Z', gd, [{ $peer: { toolType: 1, buttonState: 0x20 } }]), false);
  assert.equal(call(GD, 'onGenericMotionEvent(Landroid/view/MotionEvent;)Z', gd, [{ $peer: { toolType: 2, buttonState: 0x20 } }]), true);
  assert.equal(contextClickListener.clicks, 1);

  // Build：序列号、64 位 ABI、构建一致性与指纹分区
  const B = 'Landroid/os/Build;';
  assert.equal(stat(B, 'getSerial()Ljava/lang/String;'), 'unknown');
  assert.equal(stat(B, 'is64BitAbi(Ljava/lang/String;)Z', ['arm64-v8a']), 1);
  assert.equal(stat(B, 'is64BitAbi(Ljava/lang/String;)Z', ['armeabi-v7a']), 0);
  stat(B, 'ensureFingerprintProperty()V');
  assert.equal(stat(B, 'isBuildConsistent()Z'), 1);
  assert.equal(stat(B, 'isDebuggable()Z'), 0);
  const partitions = stat(B, 'getFingerprintedPartitions()Ljava/util/List;');
  assert.equal(partitions.$peer.items.length >= 1, true);
  assert.equal(partitions.$peer.items[0].$peer.name, 'system');
  assert.match(partitions.$peer.items[0].$peer.fingerprint, /^\S+\.js\//);
  assert.equal(stat(B, 'getRadioVersion()Ljava/lang/String;'), null);

  // AnimatedVectorDrawable：运行态、反向、回调注册与突变清理
  const AVD = 'Landroid/graphics/drawable/AnimatedVectorDrawable;';
  const avd = new (defOf(AVD).ctor)(vm, vm.allocateRawObject(AVD));
  assert.equal(call(AVD, 'isRunning()Z', avd), 0);
  call(AVD, 'start()V', avd);
  assert.equal(call(AVD, 'isRunning()Z', avd), 1);
  assert.equal(call(AVD, 'canReverse()Z', avd), 1);
  call(AVD, 'reverse()V', avd);
  assert.equal(avd.reversed, true);
  call(AVD, 'reset()V', avd);
  assert.equal(call(AVD, 'isRunning()Z', avd), 0);
  assert.equal(avd.reversed, false);
  call(AVD, 'forceAnimationOnUI()V', avd);
  assert.equal(avd.forceUi, true);
  avd.mutated = true;
  call(AVD, 'clearMutated()V', avd);
  assert.equal(avd.mutated, false);
  const animationCallback = { $peer: {} };
  call(AVD, 'registerAnimationCallback(Landroid/graphics/drawable/Animatable2$AnimationCallback;)V', avd, [animationCallback]);
  assert.equal(avd.animationCallbacks.has(animationCallback), true);
  assert.equal(call(AVD, 'unregisterAnimationCallback(Landroid/graphics/drawable/Animatable2$AnimationCallback;)Z', avd, [animationCallback]), 1);
  assert.equal(call(AVD, 'unregisterAnimationCallback(Landroid/graphics/drawable/Animatable2$AnimationCallback;)Z', avd, [animationCallback]), 0);
  call(AVD, 'registerAnimationCallback(Landroid/graphics/drawable/Animatable2$AnimationCallback;)V', avd, [animationCallback]);
  call(AVD, 'clearAnimationCallbacks()V', avd);
  assert.equal(avd.animationCallbacks.size, 0);

  // Uri：安全串、布尔查询参数、规范化、越权上报与路径前缀匹配
  const URI = 'Landroid/net/Uri;';
  const tel = stat(URI, 'parse(Ljava/lang/String;)Landroid/net/Uri;', ['tel:+8613800138000']);
  const safeTel = call(URI, 'toSafeString()Ljava/lang/String;', tel.$peer);
  assert.equal(safeTel.startsWith('tel:'), true);
  assert.equal(/[0-9]/.test(safeTel), false);
  const params = stat(URI, 'parse(Ljava/lang/String;)Landroid/net/Uri;', ['content://example/data?flag=false&other=1']);
  assert.equal(call(URI, 'getBooleanQueryParameter(Ljava/lang/String;Z)Z', params.$peer, ['flag', true]), 0);
  assert.equal(call(URI, 'getBooleanQueryParameter(Ljava/lang/String;Z)Z', params.$peer, ['other', false]), 1);
  assert.equal(call(URI, 'getBooleanQueryParameter(Ljava/lang/String;Z)Z', params.$peer, ['missing', true]), 1);
  const fileUri = stat(URI, 'parse(Ljava/lang/String;)Landroid/net/Uri;', ['file:///data/a/../b.txt']);
  const canonical = call(URI, 'getCanonicalUri()Landroid/net/Uri;', fileUri.$peer);
  assert.equal(call(URI, 'toString()Ljava/lang/String;', canonical.$peer), 'file:///data/b.txt');
  call(URI, 'checkFileUriExposed(Ljava/lang/String;)V', fileUri.$peer, ['state-test']);
  assert.equal(vm.$fileUriExposed.length, 1);
  call(URI, 'checkContentUriWithoutPermission(Ljava/lang/String;I)V', params.$peer, ['state-test', 0]);
  assert.equal(vm.$contentUriWithoutPermission.length, 1);
  const prefixBase = stat(URI, 'parse(Ljava/lang/String;)Landroid/net/Uri;', ['content://example/a/b/c']);
  const prefix = stat(URI, 'parse(Ljava/lang/String;)Landroid/net/Uri;', ['content://example/a/b']);
  assert.equal(call(URI, 'isPathPrefixMatch(Landroid/net/Uri;)Z', prefixBase.$peer, [prefix]), 1);
  assert.equal(call(URI, 'isPathPrefixMatch(Landroid/net/Uri;)Z', prefix.$peer, [prefixBase]), 0);
  const parcel = { $peer: { written: [] } };
  stat(URI, 'writeToParcel(Landroid/os/Parcel;Landroid/net/Uri;)V', [parcel, prefixBase]);
  assert.equal(parcel.$peer.written[0].kind, 'Uri');
  assert.equal(parcel.$peer.uri, 'content://example/a/b/c');

  // Insets：Rect 构造、四则运算与 Parcel 写入
  const INS = 'Landroid/graphics/Insets;';
  const fromRect = stat(INS, 'of(Landroid/graphics/Rect;)Landroid/graphics/Insets;', [{ $peer: { left: 1, top: 2, right: 3, bottom: 4 } }]);
  assert.equal(fromRect.$peer.left, 1);
  assert.equal(fromRect.$peer.bottom, 4);
  const insetsA = stat(INS, 'of(IIII)Landroid/graphics/Insets;', [1, 2, 3, 4]);
  const insetsB = stat(INS, 'of(IIII)Landroid/graphics/Insets;', [10, 20, 30, 40]);
  assert.equal(stat(INS, 'add(Landroid/graphics/Insets;Landroid/graphics/Insets;)Landroid/graphics/Insets;', [insetsA, insetsB]).$peer.left, 11);
  assert.equal(stat(INS, 'subtract(Landroid/graphics/Insets;Landroid/graphics/Insets;)Landroid/graphics/Insets;', [insetsB, insetsA]).$peer.bottom, 36);
  assert.equal(stat(INS, 'max(Landroid/graphics/Insets;Landroid/graphics/Insets;)Landroid/graphics/Insets;', [insetsA, insetsB]).$peer.top, 20);
  assert.equal(stat(INS, 'min(Landroid/graphics/Insets;Landroid/graphics/Insets;)Landroid/graphics/Insets;', [insetsA, insetsB]).$peer.right, 3);
  assert.equal(call(INS, 'describeContents()I', insetsA.$peer), 0);
  const insetsParcel = { $peer: { written: [] } };
  call(INS, 'writeToParcel(Landroid/os/Parcel;I)V', insetsA.$peer, [insetsParcel, 0]);
  assert.equal(insetsParcel.$peer.insets.left, 1);
  assert.equal(insetsParcel.$peer.written[0].kind, 'Insets');

  // MediaCodecInfo：规范名、软件/硬件标记、能力对象与 regular 副本
  const MCI = 'Landroid/media/MediaCodecInfo;';
  const codec = { vm, name: 'OMX.google.h264.decoder', className: 'OMX.google.h264.decoder', encoder: false, types: ['video/avc'] };
  assert.equal(call(MCI, 'getCanonicalName()Ljava/lang/String;', codec), 'c2.android.h264.decoder');
  assert.equal(call(MCI, 'isAlias()Z', codec), 0);
  assert.equal(call(MCI, 'isVendor()Z', codec), 0);
  assert.equal(call(MCI, 'isSoftwareOnly()Z', codec), 1);
  assert.equal(call(MCI, 'isHardwareAccelerated()Z', codec), 0);
  const capabilities = call(MCI, 'getCapabilitiesForType(Ljava/lang/String;)Landroid/media/MediaCodecInfo$CodecCapabilities;', codec, ['video/avc']);
  assert.equal(capabilities.$peer.mime, 'video/avc');
  assert.equal(capabilities.$peer.encoder, false);
  assert.throws(() => call(MCI, 'getCapabilitiesForType(Ljava/lang/String;)Landroid/media/MediaCodecInfo$CodecCapabilities;', codec, ['audio/nope']), /Unsupported mime/);
  const regular = call(MCI, 'makeRegular()Landroid/media/MediaCodecInfo;', codec, []);
  assert.equal(regular.$peer.name, 'OMX.google.h264.decoder');
  const fromList = call('Landroid/media/MediaCodecList;', 'getCodecInfoAt(I)Landroid/media/MediaCodecInfo;', { vm }, [0]);
  assert.equal(call(MCI, 'getName()Ljava/lang/String;', fromList.$peer), 'OMX.google.aac.decoder');
  assert.equal(call(MCI, 'getCanonicalName()Ljava/lang/String;', fromList.$peer), 'c2.android.aac.decoder');
}

/* 75. GridView / View$AccessibilityDelegate / StreamConfigurationMap / PointerIcon / LocaleList / Paint */
{
  // GridView：间距、列宽与重力
  const GV = 'Landroid/widget/GridView;';
  const grid = new (defOf(GV).ctor)(vm, vm.allocateRawObject(GV));
  call(GV, 'setGravity(I)V', grid, [0x11]);
  assert.equal(call(GV, 'getGravity()I', grid), 0x11);
  call(GV, 'setHorizontalSpacing(I)V', grid, [12]);
  assert.equal(call(GV, 'getHorizontalSpacing()I', grid), 12);
  assert.equal(call(GV, 'getRequestedHorizontalSpacing()I', grid), 12);
  call(GV, 'setVerticalSpacing(I)V', grid, [7]);
  assert.equal(call(GV, 'getVerticalSpacing()I', grid), 7);
  call(GV, 'setColumnWidth(I)V', grid, [120]);
  assert.equal(call(GV, 'getColumnWidth()I', grid), 120);
  assert.equal(call(GV, 'getRequestedColumnWidth()I', grid), 120);

  // View$AccessibilityDelegate：转发到 host 的内部实现
  const AD = 'Landroid/view/View$AccessibilityDelegate;';
  const a11yHostDef = new NativeClassDef('Lcom/example/A11yHost;', {
    methods: {
      'dispatchPopulateAccessibilityEventInternal(Landroid/view/accessibility/AccessibilityEvent;)Z': (self) => {
        self.dispatched = (self.dispatched || 0) + 1;
        return 1;
      },
      'onPopulateAccessibilityEventInternal(Landroid/view/accessibility/AccessibilityEvent;)V': (self) => {
        self.populated = (self.populated || 0) + 1;
      },
      'onInitializeAccessibilityEventInternal(Landroid/view/accessibility/AccessibilityEvent;)V': (self) => {
        self.initializedEvent = (self.initializedEvent || 0) + 1;
      },
      'onInitializeAccessibilityNodeInfoInternal(Landroid/view/accessibility/AccessibilityNodeInfo;)V': (self) => {
        self.initializedNode = (self.initializedNode || 0) + 1;
      },
      'addExtraDataToAccessibilityNodeInfo(Landroid/view/accessibility/AccessibilityNodeInfo;Ljava/lang/String;Landroid/os/Bundle;)V': (self) => {
        self.extra = (self.extra || 0) + 1;
      },
      'onRequestSendAccessibilityEventInternal(Landroid/view/View;Landroid/view/accessibility/AccessibilityEvent;)Z': (self) => {
        self.requested = (self.requested || 0) + 1;
        return 1;
      },
      'getAccessibilityNodeProvider()Landroid/view/accessibility/AccessibilityNodeProvider;': (self) => {
        self.providerAsked = true;
        return null;
      },
      'createAccessibilityNodeInfo()Landroid/view/accessibility/AccessibilityNodeInfo;': (self) => {
        self.nodeCreated = true;
        return null;
      },
    },
  });
  vm.registry.registerNative(a11yHostDef);
  const a11yHost = vm.allocateRawObject('Lcom/example/A11yHost;');
  const delegate = { $peer: {} };
  const a11yEvent = { $peer: {} };
  const a11yInfo = { $peer: {} };
  assert.equal(call(AD, 'dispatchPopulateAccessibilityEvent(Landroid/view/View;Landroid/view/accessibility/AccessibilityEvent;)Z', delegate, [a11yHost, a11yEvent]), 1);
  call(AD, 'onPopulateAccessibilityEvent(Landroid/view/View;Landroid/view/accessibility/AccessibilityEvent;)V', delegate, [a11yHost, a11yEvent]);
  call(AD, 'onInitializeAccessibilityEvent(Landroid/view/View;Landroid/view/accessibility/AccessibilityEvent;)V', delegate, [a11yHost, a11yEvent]);
  call(AD, 'onInitializeAccessibilityNodeInfo(Landroid/view/View;Landroid/view/accessibility/AccessibilityNodeInfo;)V', delegate, [a11yHost, a11yInfo]);
  call(AD, 'addExtraDataToAccessibilityNodeInfo(Landroid/view/View;Landroid/view/accessibility/AccessibilityNodeInfo;Ljava/lang/String;Landroid/os/Bundle;)V',
    delegate, [a11yHost, a11yInfo, 'key', null]);
  assert.equal(call(AD, 'onRequestSendAccessibilityEvent(Landroid/view/ViewGroup;Landroid/view/View;Landroid/view/accessibility/AccessibilityEvent;)Z',
    delegate, [a11yHost, a11yHost, a11yEvent]), 1);
  assert.equal(call(AD, 'getAccessibilityNodeProvider(Landroid/view/View;)Landroid/view/accessibility/AccessibilityNodeProvider;', delegate, [a11yHost]), null);
  assert.equal(call(AD, 'createAccessibilityNodeInfo(Landroid/view/View;)Landroid/view/accessibility/AccessibilityNodeInfo;', delegate, [a11yHost]), null);
  assert.equal(a11yHost.dispatched, 1);
  assert.equal(a11yHost.populated, 1);
  assert.equal(a11yHost.initializedEvent, 1);
  assert.equal(a11yHost.initializedNode, 1);
  assert.equal(a11yHost.extra, 1);
  assert.equal(a11yHost.requested, 1);
  assert.equal(a11yHost.providerAsked, true);
  assert.equal(a11yHost.nodeCreated, true);

  // StreamConfigurationMap：构造派生格式、尺寸支持与静态换算
  const SCM = 'Landroid/hardware/camera2/params/StreamConfigurationMap;';
  const scmCtorKeys = [...defOf(SCM).methods.keys()].filter((key) => key.startsWith('<init>'));
  assert.equal(scmCtorKeys.length, 2);
  const scm = {};
  const outputConfigs = { $data: [{ $peer: { format: 35 } }, { $peer: { format: 256 } }] };
  const inputConfigs = { $data: [{ $peer: { format: 32 } }] };
  call(SCM, scmCtorKeys[0], scm,
    [outputConfigs, null, null, inputConfigs, null, null, null, null, null, null, null, null, null, null, false]);
  assert.deepEqual(scm.formats, [35, 256]);
  assert.deepEqual(scm.inputFormats, [32]);
  assert.equal(call(SCM, 'isOutputSupportedFor(Landroid/util/Size;I)Z', scm, [{ $peer: { width: 1920, height: 1080 } }, 35]), 1);
  assert.equal(call(SCM, 'isOutputSupportedFor(Landroid/util/Size;I)Z', scm, [{ $peer: { width: 1920, height: 1080 } }, 34]), 0);
  assert.equal(call(SCM, 'isOutputSupportedFor(Landroid/util/Size;I)Z', scm, [{ $peer: { width: 0, height: 0 } }, 35]), 0);
  assert.equal(stat(SCM, 'imageFormatToPublic(I)I', [35]), 35);
  assert.equal(stat(SCM, 'depthFormatToPublic(I)I', [0x101]), 0x101);
  assert.deepEqual(stat(SCM, 'imageFormatToInternal([I)[I', [intArray([256, 35])]).$data, [33, 35]);
  assert.equal(stat(SCM, 'compareSizes(IIII)I', [640, 480, 1280, 720]), -1);
  assert.equal(stat(SCM, 'compareSizes(IIII)I', [1280, 720, 1280, 720]), 0);
  assert.equal(stat(SCM, 'formatToString(I)Ljava/lang/String;', [0x101]), 'DEPTH16');
  assert.equal(stat(SCM, 'formatToString(I)Ljava/lang/String;', [35]), 'YUV_420_888');

  // PointerIcon：空图标、创建/加载、类型与 Parcel
  const PI = 'Landroid/view/PointerIcon;';
  const nullIcon = stat(PI, 'getNullIcon()Landroid/view/PointerIcon;');
  assert.equal(call(PI, 'getType()I', nullIcon), 0);
  stat(PI, 'setUseLargeIcons(Z)V', [true]);
  assert.equal(vm.$useLargePointerIcons, true);
  const created = stat(PI, 'create(Landroid/graphics/Bitmap;FF)Landroid/view/PointerIcon;',
    [{ $peer: { image: { width: 2, height: 2 } } }, 1.5, 2.5]);
  assert.equal(call(PI, 'getType()I', created), -1);
  assert.equal(created.hotSpotX, 1.5);
  assert.equal(created.hotSpotY, 2.5);
  const loaded = stat(PI, 'load(Landroid/content/res/Resources;I)Landroid/view/PointerIcon;', [{ $peer: {} }, 0x7f010001]);
  assert.equal(loaded.resourceId, 0x7f010001);
  const iconPeer = { type: 1002, hotSpotX: 3, hotSpotY: 4, resourceId: 0 };
  assert.equal(call(PI, 'describeContents()I', iconPeer), 0);
  const iconParcel = { $peer: { written: [] } };
  call(PI, 'writeToParcel(Landroid/os/Parcel;I)V', iconPeer, [iconParcel, 0]);
  assert.equal(iconParcel.$peer.pointerIcon.type, 1002);
  assert.equal(iconParcel.$peer.pointerIcon.hotSpotY, 4);
  assert.equal(call(PI, 'load(Landroid/content/Context;)Landroid/view/PointerIcon;', iconPeer), iconPeer);

  // LocaleList：首匹配、英语兜底、伪语言与按用户设置默认
  const LL = 'Landroid/os/LocaleList;';
  const localeList = stat(LL, 'forLanguageTags(Ljava/lang/String;)Landroid/os/LocaleList;', ['en-US,fr-FR']);
  const tags = (values) => vm.newArray('[Ljava/lang/String;', values.length, values);
  assert.equal(call(LL, 'getFirstMatchIndex([Ljava/lang/String;)I', localeList.$peer, [tags(['fr'])]), 1);
  assert.equal(call(LL, 'getFirstMatchIndex([Ljava/lang/String;)I', localeList.$peer, [tags(['ja'])]), -1);
  const primaryLocale = { $peer: { language: 'de', country: 'DE' } };
  const combined = {};
  call(LL, '<init>(Ljava/util/Locale;Landroid/os/LocaleList;)V', combined, [primaryLocale, localeList]);
  assert.equal(combined.locales[0], primaryLocale);
  assert.equal(combined.locales.length, 3);
  assert.equal(call(LL, 'getFirstMatchWithEnglishSupported([Ljava/lang/String;)Ljava/util/Locale;', combined, [tags(['ja'])]), combined.locales[1]);
  assert.equal(call(LL, 'getFirstMatchIndexWithEnglishSupported([Ljava/lang/String;)I', combined, [tags(['ja'])]), 1);
  assert.equal(call(LL, 'getFirstMatchIndexWithEnglishSupported(Ljava/util/Collection;)I', combined, [{ $peer: { items: ['ja'] } }]), 1);
  assert.equal(stat(LL, 'isPseudoLocale(Ljava/util/Locale;)Z', [{ $peer: { language: 'en', country: 'XA' } }]), 1);
  assert.equal(stat(LL, 'isPseudoLocalesOnly([Ljava/lang/String;)Z', [tags(['en-XA', 'ar-XB'])]), 1);
  assert.equal(stat(LL, 'isPseudoLocalesOnly([Ljava/lang/String;)Z', [tags(['en-XA', 'fr-FR'])]), 0);
  stat(LL, 'setDefault(Landroid/os/LocaleList;I)V', [localeList, 10]);

  // Paint：兼容缩放、原生句柄、双向标志、Rasterizer、阴影层与文本游标
  const PT = 'Landroid/graphics/Paint;';
  const paint = new (defOf(PT).ctor)(vm, vm.allocateRawObject(PT));
  vm.$paintNativeIds = 0;
  call(PT, 'setCompatibilityScaling(F)V', paint, [2.5]);
  assert.equal(paint.$compatibilityScaling, 2.5);
  assert.equal(call(PT, 'getNativeInstance()J', paint), 1n);
  assert.equal(call(PT, 'getNativeInstance()J', paint), 1n);
  assert.equal(call(PT, 'getBidiFlags()I', {}), 2);
  call(PT, 'setBidiFlags(I)V', paint, [3]);
  assert.equal(call(PT, 'getBidiFlags()I', paint), 3);
  const rasterizer = { $peer: {} };
  assert.equal(call(PT, 'setRasterizer(Landroid/graphics/Rasterizer;)Landroid/graphics/Rasterizer;', paint, [rasterizer]), null);
  assert.equal(call(PT, 'getRasterizer()Landroid/graphics/Rasterizer;', paint), rasterizer);
  assert.equal(call(PT, 'setRasterizer(Landroid/graphics/Rasterizer;)Landroid/graphics/Rasterizer;', paint, [null]), rasterizer);
  assert.equal(call(PT, 'hasShadowLayer()Z', paint), 0);
  paint.paint.shadowLayer = { color: 0xff000000 };
  assert.equal(call(PT, 'hasShadowLayer()Z', paint), 1);
  assert.equal(call(PT, 'getTextRunCursor(Ljava/lang/String;IIZII)I', paint, ['ab😀cd', 0, 6, false, 3, 0]), 4);
  assert.equal(call(PT, 'getTextRunCursor(Ljava/lang/String;IIZII)I', paint, ['ab😀cd', 0, 6, false, 3, 2]), 2);
}

/* 76. PackageItemInfo / RotateDrawable / WindowInsets / ShapeDrawable / Animator / TypedArray */
{
  // PackageItemInfo：安全标签、默认图标、调试输出与静态开关
  const PII = 'Landroid/content/pm/PackageItemInfo;';
  const pmDef = new NativeClassDef('Lcom/example/StatePm;', {
    methods: {
      'getDefaultActivityIcon()Landroid/graphics/drawable/Drawable;': (self) => {
        self.iconAsked = (self.iconAsked || 0) + 1;
        return null;
      },
      'getDefaultActivityBanner()Landroid/graphics/drawable/Drawable;': (self) => {
        self.bannerAsked = (self.bannerAsked || 0) + 1;
        return null;
      },
      'getText(Ljava/lang/String;ILandroid/content/pm/ApplicationInfo;)Ljava/lang/CharSequence;': (self) => {
        self.textAsked = (self.textAsked || 0) + 1;
        return 'Localized';
      },
    },
  });
  vm.registry.registerNative(pmDef);
  const pm = vm.allocateRawObject('Lcom/example/StatePm;');
  const piiObject = vm.allocateRawObject(PII);
  const pii = new (defOf(PII).ctor)(vm, piiObject);
  piiObject.$peer = pii;
  pii.name = 'com.example.Item';
  pii.packageName = 'com.example';
  pii.labelRes = 0x7f0f0001;
  pii.nonLocalizedLabel = null;
  assert.equal(call(PII, 'loadUnsafeLabel(Landroid/content/pm/PackageManager;)Ljava/lang/CharSequence;', pii, [pm]), 'Localized');
  assert.equal(pm.textAsked, 1);
  assert.equal(call(PII, 'loadSafeLabel(Landroid/content/pm/PackageManager;)Ljava/lang/CharSequence;', pii, [pm]), 'Localized');
  pii.nonLocalizedLabel = 'Bad\u202EItem';
  assert.equal(call(PII, 'loadSafeLabel(Landroid/content/pm/PackageManager;FI)Ljava/lang/CharSequence;', pii, [pm, 600, 0]), 'Bad\u202EItem');
  pii.nonLocalizedLabel = null;
  pii.labelRes = 0;
  pii.name = 'Bad\u202EItem';
  assert.equal(call(PII, 'loadSafeLabel(Landroid/content/pm/PackageManager;FI)Ljava/lang/CharSequence;', pii, [pm, 600, 0]), 'BadItem');
  pii.name = 'com.example.Item';
  pii.nonLocalizedLabel = null;
  assert.equal(call(PII, 'loadDefaultBanner(Landroid/content/pm/PackageManager;)Landroid/graphics/drawable/Drawable;', pii, [pm]), null);
  assert.equal(pm.bannerAsked, 1);
  assert.equal(call(PII, 'loadDefaultLogo(Landroid/content/pm/PackageManager;)Landroid/graphics/drawable/Drawable;', pii, [pm]), null);
  assert.equal(pm.iconAsked, 1);
  const proto = { $peer: { written: [] } };
  call(PII, 'dumpDebug(Landroid/util/proto/ProtoOutputStream;JI)V', pii, [proto, 7, 1]);
  assert.equal(proto.$peer.written[0].packageItem.name, 'com.example.Item');
  assert.equal(proto.$peer.written[0].visibility, 1);
  const applicationInfo = { $peer: { packageName: 'com.example' } };
  pii.applicationInfo = applicationInfo;
  assert.equal(call(PII, 'getApplicationInfo()Landroid/content/pm/ApplicationInfo;', pii), applicationInfo);
  stat(PII, 'forceSafeLabels()V');
  assert.equal(vm.$forceSafeLabels, true);

  // RotateDrawable：角度与相对轴心
  const RD = 'Landroid/graphics/drawable/RotateDrawable;';
  const rotate = new (defOf(RD).ctor)(vm, vm.allocateRawObject(RD));
  call(RD, 'setFromDegrees(F)V', rotate, [30]);
  call(RD, 'setToDegrees(F)V', rotate, [90]);
  assert.equal(call(RD, 'getFromDegrees()F', rotate), 30);
  assert.equal(call(RD, 'getToDegrees()F', rotate), 90);
  call(RD, 'setPivotX(F)V', rotate, [0.25]);
  assert.equal(call(RD, 'getPivotX()F', rotate), 0.25);
  assert.equal(call(RD, 'isPivotXRelative()Z', rotate), 0);
  call(RD, 'setPivotXRelative(Z)V', rotate, [true]);
  assert.equal(call(RD, 'isPivotXRelative()Z', rotate), 1);
  call(RD, 'setPivotY(F)V', rotate, [0.75]);
  assert.equal(call(RD, 'getPivotY()F', rotate), 0.75);
  call(RD, 'setPivotYRelative(Z)V', rotate, [true]);
  assert.equal(call(RD, 'isPivotYRelative()Z', rotate), 1);

  // WindowInsets：Rect 构造、未检查内缩、Rect 内缩与兼容边距写入
  const WI = 'Landroid/view/WindowInsets;';
  const insets = {};
  call(WI, '<init>(Landroid/graphics/Rect;)V', insets, [{ $peer: { left: 1, top: 2, right: 3, bottom: 4 } }]);
  assert.equal(insets.left, 1);
  assert.equal(insets.stableBottom, 4);
  const insetsRect = call(WI, 'getSystemWindowInsetsAsRect()Landroid/graphics/Rect;', insets);
  assert.equal(insetsRect.$peer.left, 1);
  assert.equal(insetsRect.$peer.bottom, 4);
  const legacy = {};
  call(WI, '<init>(Landroid/graphics/Rect;Landroid/graphics/Rect;ZZLandroid/view/DisplayCutout;)V', legacy, [
    { $peer: { left: 5, top: 6, right: 7, bottom: 8 } },
    { $peer: { left: 9, top: 10, right: 11, bottom: 12 } }, true, true, null,
  ]);
  assert.equal(legacy.stableLeft, 9);
  assert.equal(legacy.isRound, true);
  assert.equal(call(WI, 'shouldAlwaysConsumeSystemBars()Z', legacy), 1);
  const unchecked = call(WI, 'insetUnchecked(IIII)Landroid/view/WindowInsets;', insets, [5, 0, 0, 0]);
  assert.equal(unchecked.$peer.left, -4);
  assert.equal(unchecked.$peer.stableLeft, -4);
  const rectInset = call(WI, 'inset(Landroid/graphics/Rect;)Landroid/view/WindowInsets;', insets, [{ $peer: { left: 1, top: 1, right: 1, bottom: 1 } }]);
  assert.equal(rectInset.$peer.left, 0);
  assert.equal(rectInset.$peer.bottom, 3);
  const typeInsets = vm.newArray('[Landroid/graphics/Insets;', 3, null);
  stat(WI, 'assignCompatInsets([Landroid/graphics/Insets;Landroid/graphics/Rect;)V',
    [typeInsets, { $peer: { left: 2, top: 3, right: 4, bottom: 5 } }]);
  assert.equal(typeInsets.$data[1].$peer.left, 2);
  assert.equal(typeInsets.$data[2].$peer.bottom, 5);

  // ShapeDrawable：ShaderFactory、padding、Xfermode、标签与 onDraw
  const SD = 'Landroid/graphics/drawable/ShapeDrawable;';
  const shapeDrawable = new (defOf(SD).ctor)(vm, vm.allocateRawObject(SD));
  const shaderFactory = { $peer: {} };
  call(SD, 'setShaderFactory(Landroid/graphics/drawable/ShapeDrawable$ShaderFactory;)V', shapeDrawable, [shaderFactory]);
  assert.equal(call(SD, 'getShaderFactory()Landroid/graphics/drawable/ShapeDrawable$ShaderFactory;', shapeDrawable), shaderFactory);
  call(SD, 'setPadding(IIII)V', shapeDrawable, [1, 2, 3, 4]);
  assert.deepEqual(shapeDrawable.padding, { left: 1, top: 2, right: 3, bottom: 4 });
  call(SD, 'setPadding(Landroid/graphics/Rect;)V', shapeDrawable, [{ $peer: { left: 5, top: 6, right: 7, bottom: 8 } }]);
  assert.equal(shapeDrawable.padding.left, 5);
  const xfermode = { $peer: {} };
  call(SD, 'setXfermode(Landroid/graphics/Xfermode;)V', shapeDrawable, [xfermode]);
  assert.equal(shapeDrawable.paint.xfermode, xfermode);
  assert.equal(call(SD, 'inflateTag(Ljava/lang/String;Landroid/content/res/Resources;Lorg/xmlpull/v1/XmlPullParser;Landroid/util/AttributeSet;)Z',
    shapeDrawable, ['shader', null, null, null]), true);
  assert.equal(call(SD, 'inflateTag(Ljava/lang/String;Landroid/content/res/Resources;Lorg/xmlpull/v1/XmlPullParser;Landroid/util/AttributeSet;)Z',
    shapeDrawable, ['notShader', null, null, null]), false);
  shapeDrawable.mutated = true;
  call(SD, 'clearMutated()V', shapeDrawable);
  assert.equal(shapeDrawable.mutated, false);
  const shapeDef = new NativeClassDef('Lcom/example/TestShape;', {
    methods: {
      'draw(Landroid/graphics/Canvas;Landroid/graphics/Paint;)V': (self) => {
        self.drawn = (self.drawn || 0) + 1;
      },
    },
  });
  vm.registry.registerNative(shapeDef);
  const shapeObject = vm.allocateRawObject('Lcom/example/TestShape;');
  call(SD, 'onDraw(Landroid/graphics/drawable/shapes/Shape;Landroid/graphics/Canvas;Landroid/graphics/Paint;)V',
    shapeDrawable, [shapeObject, { $peer: {} }, { $peer: {} }]);
  assert.equal(shapeObject.drawn, 1);

  // Animator：变更配置位、常量状态、反向能力与异步开关
  const AN = 'Landroid/animation/Animator;';
  const animator = new (defOf(AN).ctor)(vm, vm.allocateRawObject(AN));
  assert.equal(call(AN, 'getChangingConfigurations()I', animator), 0);
  call(AN, 'setChangingConfigurations(I)V', animator, [0x10]);
  assert.equal(call(AN, 'getChangingConfigurations()I', animator), 0x10);
  call(AN, 'appendChangingConfigurations(I)V', animator, [0x4]);
  assert.equal(call(AN, 'getChangingConfigurations()I', animator), 0x14);
  assert.equal(call(AN, 'createConstantState()Landroid/content/res/ConstantState;', animator), null);
  assert.equal(call(AN, 'canReverse()Z', animator), 0);
  assert.throws(() => call(AN, 'reverse()V', animator), /Reverse is not supported/);
  call(AN, 'setAllowRunningAsynchronously(Z)V', animator, [true]);
  assert.equal(animator.allowRunningAsynchronously, true);

  // TypedArray：非配置字符串、ComplexColor、theme 属性、密度 Drawable 与 theme 数组
  const TA = 'Landroid/content/res/TypedArray;';
  const typedArray = {};
  call(TA, '<init>(Landroid/content/res/Resources;)V', typedArray, [{ $peer: {} }]);
  typedArray.values = new Map([[0, 0x01010000], [1, 0xff112233]]);
  typedArray.attrIds = null;
  typedArray.length = () => 2;
  typedArray.getIndexCount = () => 2;
  typedArray.hasValue = (index) => index === 0 || index === 1;
  typedArray.getString = (index) => (index === 1 ? 'hello' : null);
  typedArray.getColor = (index) => (index === 1 ? 0xff112233 : undefined);
  typedArray.getResourceId = () => 0;
  typedArray.getDrawable = () => ({ kind: 'fallback-drawable' });
  assert.equal(call(TA, 'getNonConfigurationString(II)Ljava/lang/String;', typedArray, [1, 0]), 'hello');
  assert.equal(call(TA, 'getNonConfigurationString(II)Ljava/lang/String;', typedArray, [0, 0]), null);
  const complexColor = call(TA, 'getComplexColor(I)Landroid/content/res/ComplexColor;', typedArray, [1]);
  assert.equal(complexColor.$peer.colors[0], 0xff112233);
  assert.equal(call(TA, 'getThemeAttributeId(II)I', typedArray, [0, -1]), 0x01010000);
  assert.equal(call(TA, 'getThemeAttributeId(II)I', typedArray, [1, -1]), -1);
  assert.equal(call(TA, 'getDrawableForDensity(II)Landroid/graphics/drawable/Drawable;', typedArray, [1, 160]).kind, 'fallback-drawable');
  const themeAttrs = call(TA, 'extractThemeAttrs()[I', typedArray, []);
  assert.deepEqual(themeAttrs.$data, [0x01010000, 0]);
  const themeOut = vm.newArray('[I', 2, [0, 0]);
  const filled = call(TA, 'extractThemeAttrs([I)[I', typedArray, [themeOut]);
  assert.equal(filled, themeOut);
  assert.deepEqual(filled.$data, [0x01010000, 0]);
}

/* 77. Display$Mode / RelativeLayout / AdapterView / PreferenceManager / Animator$AnimatorListener / ForegroundColorSpan */
{
  // Display$Mode：构造、倍率匹配、替代刷新率与 Parcel
  const DM = 'Landroid/view/Display$Mode;';
  const displayMode = new (defOf(DM).ctor)(vm, vm.allocateRawObject(DM));
  call(DM, '<init>(IIIF)V', displayMode, [3, 1080, 2400, 90]);
  assert.equal(call(DM, 'getModeId()I', displayMode), 3);
  assert.equal(call(DM, 'getPhysicalWidth()I', displayMode), 1080);
  assert.equal(call(DM, 'getPhysicalHeight()I', displayMode), 2400);
  assert.equal(call(DM, 'getRefreshRate()F', displayMode), 90);
  assert.equal(call(DM, 'matches(IIF)Z', displayMode, [1080, 2400, 90]), 1);
  assert.equal(call(DM, 'matches(IIF)Z', displayMode, [1080, 2400, 60]), 0);
  assert.equal(call(DM, 'equalsExceptRefreshRate(Landroid/view/Display$Mode;)Z', displayMode,
    [{ $peer: { modeId: 3, physicalWidth: 1080, physicalHeight: 2400, refreshRate: 60 } }]), 1);
  const altMode = new (defOf(DM).ctor)(vm, vm.allocateRawObject(DM));
  call(DM, '<init>(IIIF[F)V', altMode, [4, 1080, 2400, 120, vm.newArray('[F', 2, [60, 90])]);
  assert.deepEqual(call(DM, 'getAlternativeRefreshRates()[F', altMode).$data, [60, 90]);
  assert.equal(call(DM, 'describeContents()I', displayMode), 0);
  const modeParcel = { $peer: { written: [] } };
  call(DM, 'writeToParcel(Landroid/os/Parcel;I)V', displayMode, [modeParcel, 0]);
  assert.equal(modeParcel.$peer.mode.modeId, 3);
  assert.equal(modeParcel.$peer.mode.refreshRate, 90);

  // RelativeLayout：忽略重力、重力组合与 LayoutParams 生成
  const RL = 'Landroid/widget/RelativeLayout;';
  const relative = new (defOf(RL).ctor)(vm, vm.allocateRawObject(RL));
  call(RL, 'setIgnoreGravity(I)V', relative, [5]);
  assert.equal(call(RL, 'getIgnoreGravity()I', relative), 5);
  call(RL, 'setGravity(I)V', relative, [0x11]);
  assert.equal(call(RL, 'getGravity()I', relative), 0x11);
  call(RL, 'setHorizontalGravity(I)V', relative, [1]);
  assert.equal(call(RL, 'getGravity()I', relative) & 0x00800007, 1);
  call(RL, 'setVerticalGravity(I)V', relative, [0x10]);
  assert.equal(call(RL, 'getGravity()I', relative) & 0x00700070, 0x10);
  const relativeParams = call(RL, 'generateLayoutParams(Landroid/util/AttributeSet;)Landroid/widget/RelativeLayout$LayoutParams;', relative, [null]);
  assert.equal(vm.registry.classNameOf(relativeParams), 'Landroid/widget/RelativeLayout$LayoutParams;');

  // AdapterView：长按监听、空视图、选中项与选中视图
  const AV = 'Landroid/widget/AdapterView;';
  const adapterView = new (defOf(AV).ctor)(vm, vm.allocateRawObject(AV));
  const longClickListener = { $peer: {} };
  call(AV, 'setOnItemLongClickListener(Landroid/widget/AdapterView$OnItemLongClickListener;)V', adapterView, [longClickListener]);
  assert.equal(call(AV, 'getOnItemLongClickListener()Landroid/widget/AdapterView$OnItemLongClickListener;', adapterView), longClickListener);
  const emptyView = { $peer: {} };
  call(AV, 'setEmptyView(Landroid/view/View;)V', adapterView, [emptyView]);
  assert.equal(call(AV, 'getEmptyView()Landroid/view/View;', adapterView), emptyView);
  assert.equal(call(AV, 'getSelectedView()Landroid/view/View;', adapterView), null);
  assert.equal(call(AV, 'getSelectedItem()Ljava/lang/Object;', adapterView), null);
  adapterView.view.$selectedPosition = 0;
  const selectedObject = { $peer: { kind: 'selected' } };
  adapterView.view.$items = [{ $javaObject: selectedObject }];
  assert.equal(call(AV, 'getSelectedView()Landroid/view/View;', adapterView), selectedObject);
  adapterView.view.adapter = null;
  assert.equal(call(AV, 'getSelectedItem()Ljava/lang/Object;', adapterView), null);

  // PreferenceManager：构造、凭据存储、资源填充与 Activity 停止监听
  const PM = 'Landroid/preference/PreferenceManager;';
  const activity = { $peer: { vm } };
  const manager = new (defOf(PM).ctor)(vm, vm.allocateRawObject(PM));
  call(PM, '<init>(Landroid/app/Activity;I)V', manager, [activity, 3]);
  assert.equal(manager.activity, activity);
  assert.equal(manager.preferencesMode, 3);
  call(PM, 'setStorageCredentialProtected()V', manager);
  assert.equal(call(PM, 'isStorageCredentialProtected()Z', manager), 1);
  assert.equal(call(PM, 'isStorageDefault()Z', manager), 0);
  const screen = { $peer: {} };
  const inflated = call(PM, 'inflateFromResource(Landroid/content/Context;ILandroid/preference/PreferenceScreen;)Landroid/preference/PreferenceScreen;',
    manager, [{ $peer: {} }, 0x7f050001, screen]);
  assert.equal(inflated, screen);
  assert.equal(screen.$peer.xmlResId, 0x7f050001);
  const stopListener = { $peer: {} };
  call(PM, 'registerOnActivityStopListener(Landroid/preference/PreferenceManager$OnActivityStopListener;)V', manager, [stopListener]);
  assert.equal(manager.stopListeners.length, 1);
  call(PM, 'unregisterOnActivityStopListener(Landroid/preference/PreferenceManager$OnActivityStopListener;)V', manager, [stopListener]);
  assert.equal(manager.stopListeners.length, 0);

  // Animator$AnimatorListener：单参默认实现转发到双参默认实现
  const AL = 'Landroid/animation/Animator$AnimatorListener;';
  const animListenerDef = new NativeClassDef('Lcom/example/AnimListener;', {
    methods: {
      'onAnimationStart(Landroid/animation/Animator;Z)V': (self) => { self.started = (self.started || 0) + 1; },
      'onAnimationEnd(Landroid/animation/Animator;Z)V': (self) => { self.ended = (self.ended || 0) + 1; },
    },
  });
  vm.registry.registerNative(animListenerDef);
  const animListener = vm.allocateRawObject('Lcom/example/AnimListener;');
  const dummyAnimator = { $peer: {} };
  call(AL, 'onAnimationStart(Landroid/animation/Animator;)V', animListener, [dummyAnimator]);
  call(AL, 'onAnimationEnd(Landroid/animation/Animator;)V', animListener, [dummyAnimator]);
  assert.equal(animListener.started, 1);
  assert.equal(animListener.ended, 1);
  call(AL, 'onAnimationCancel(Landroid/animation/Animator;)V', animListener, [dummyAnimator]);
  assert.equal(animListener.cancelledAnimator, dummyAnimator);
  call(AL, 'onAnimationRepeat(Landroid/animation/Animator;)V', animListener, [dummyAnimator]);
  assert.equal(animListener.repeatedAnimator, dummyAnimator);

  // ForegroundColorSpan：Parcel 构造、类型 id 与读写
  const FCS = 'Landroid/text/style/ForegroundColorSpan;';
  const span = new (defOf(FCS).ctor)(vm, vm.allocateRawObject(FCS));
  call(FCS, '<init>(I)V', span, [0xff00ff00]);
  assert.equal(call(FCS, 'getForegroundColor()I', span), (0xff00ff00 | 0));
  assert.equal(call(FCS, 'getSpanTypeId()I', span), 2);
  assert.equal(call(FCS, 'getSpanTypeIdInternal()I', span), 2);
  assert.equal(call(FCS, 'describeContents()I', span), 0);
  const spanParcel = { $peer: { written: [] } };
  call(FCS, 'writeToParcel(Landroid/os/Parcel;I)V', span, [spanParcel, 0]);
  assert.equal(spanParcel.$peer.int, (0xff00ff00 | 0));
  const spanFromParcel = {};
  call(FCS, '<init>(Landroid/os/Parcel;)V', spanFromParcel, [spanParcel]);
  assert.equal(spanFromParcel.color >>> 0, 0xff00ff00);
  call(FCS, 'writeToParcelInternal(Landroid/os/Parcel;I)V', span, [spanParcel, 0]);
  assert.equal(spanParcel.$peer.written.at(-1).kind, 'int');
}

/* 78. BackgroundColorSpan / Drawable / SparseIntArray / TextClock / RelativeLayout$LayoutParams / OnGestureListener / ViewGroup$LayoutParams / CameraCharacteristics$Key */
{
  // BackgroundColorSpan：Parcel 构造、类型 id 与读写
  const BCS = 'Landroid/text/style/BackgroundColorSpan;';
  const backgroundSpan = new (defOf(BCS).ctor)(vm, vm.allocateRawObject(BCS));
  call(BCS, '<init>(I)V', backgroundSpan, [0x3300ff00]);
  assert.equal(call(BCS, 'getBackgroundColor()I', backgroundSpan), (0x3300ff00 | 0));
  assert.equal(call(BCS, 'getSpanTypeId()I', backgroundSpan), 12);
  assert.equal(call(BCS, 'getSpanTypeIdInternal()I', backgroundSpan), 12);
  assert.equal(call(BCS, 'describeContents()I', backgroundSpan), 0);
  const backgroundParcel = { $peer: { written: [] } };
  call(BCS, 'writeToParcel(Landroid/os/Parcel;I)V', backgroundSpan, [backgroundParcel, 0]);
  assert.equal(backgroundParcel.$peer.int, (0x3300ff00 | 0));
  const backgroundFromParcel = {};
  call(BCS, '<init>(Landroid/os/Parcel;)V', backgroundFromParcel, [backgroundParcel]);
  assert.equal(backgroundFromParcel.color >>> 0, 0x3300ff00);
  call(BCS, 'writeToParcelInternal(Landroid/os/Parcel;I)V', backgroundSpan, [backgroundParcel, 0]);
  assert.equal(backgroundParcel.$peer.written.at(-1).kind, 'int');

  // Drawable：Xfermode、突变清理、属性获取、Tint/Blend 解析
  const DR = 'Landroid/graphics/drawable/Drawable;';
  const baseDrawable = new (defOf(DR).ctor)(vm, vm.allocateRawObject(DR));
  const drawableXfermode = { $peer: {} };
  call(DR, 'setXfermode(Landroid/graphics/Xfermode;)V', baseDrawable, [drawableXfermode]);
  assert.equal(baseDrawable.xfermode, drawableXfermode);
  baseDrawable.mutated = true;
  call(DR, 'clearMutated()V', baseDrawable);
  assert.equal(baseDrawable.mutated, false);
  const obtainedAttributes = stat(DR, 'obtainAttributes(Landroid/content/res/Resources;Landroid/content/res/Resources$Theme;Landroid/util/AttributeSet;[I)Landroid/content/res/TypedArray;',
    [{ $peer: {} }, null, { $peer: {} }, vm.newArray('[I', 0, [])]);
  assert.equal(vm.registry.classNameOf(obtainedAttributes), 'Landroid/content/res/TypedArray;');
  assert.equal(stat(DR, 'parseTintMode(ILandroid/graphics/PorterDuff$Mode;)Landroid/graphics/PorterDuff$Mode;', [5, null]).name, 'SRC_IN');
  assert.equal(stat(DR, 'parseTintMode(ILandroid/graphics/PorterDuff$Mode;)Landroid/graphics/PorterDuff$Mode;', [99, null]), null);
  assert.equal(stat(DR, 'parseBlendMode(ILandroid/graphics/BlendMode;)Landroid/graphics/BlendMode;', [3, null]).name, 'SRC_OVER');
  assert.equal(stat(DR, 'createFromXmlForDensity(Landroid/content/res/Resources;Lorg/xmlpull/v1/XmlPullParser;ILandroid/content/res/Resources$Theme;)Landroid/graphics/drawable/Drawable;',
    [null, null, 0, null]), null);

  // SparseIntArray：容量构造、值定位、按索引写值、追加与克隆
  const SIA = 'Landroid/util/SparseIntArray;';
  const sparseInts = new (defOf(SIA).ctor)(vm, vm.allocateRawObject(SIA));
  call(SIA, '<init>(I)V', sparseInts, [8]);
  call(SIA, 'put(II)V', sparseInts, [5, 50]);
  call(SIA, 'put(II)V', sparseInts, [1, 10]);
  call(SIA, 'append(II)V', sparseInts, [9, 90]);
  assert.deepEqual(call(SIA, 'copyKeys()[I', sparseInts).$data, [1, 5, 9]);
  assert.equal(call(SIA, 'indexOfValue(I)I', sparseInts, [90]), 2);
  call(SIA, 'setValueAt(II)V', sparseInts, [0, 11]);
  assert.equal(call(SIA, 'get(I)I', sparseInts, [1]), 11);
  const sparseClone = call(SIA, 'clone()Landroid/util/SparseIntArray;', sparseInts);
  assert.equal(sparseClone.$peer.entries.get(9), 90);

  // TextClock：内容描述格式、当前用户时间、刷新与停表
  const TC = 'Landroid/widget/TextClock;';
  const textClock = new (defOf(TC).ctor)(vm, vm.allocateRawObject(TC));
  call(TC, 'setFormat12Hour(Ljava/lang/CharSequence;)V', textClock, ['h:mm a']);
  call(TC, 'setFormat24Hour(Ljava/lang/CharSequence;)V', textClock, ['HH:mm:ss']);
  call(TC, 'setContentDescriptionFormat12Hour(Ljava/lang/CharSequence;)V', textClock, ['CD12']);
  call(TC, 'setContentDescriptionFormat24Hour(Ljava/lang/CharSequence;)V', textClock, ['CD24']);
  assert.equal(textClock.contentDescriptionFormat12, 'CD12');
  assert.equal(textClock.contentDescriptionFormat24, 'CD24');
  call(TC, 'setShowCurrentUserTime(Z)V', textClock, [true]);
  assert.equal(textClock.showCurrentUserTime, true);
  assert.equal(typeof call(TC, 'getFormat()Ljava/lang/CharSequence;', textClock), 'string');
  textClock.view.setText = (value) => { textClock.view.text = String(value); };
  call(TC, 'refreshTime()V', textClock);
  assert.match(String(textClock.view.text), /\d/);
  call(TC, 'disableClockTick()V', textClock);
  assert.equal(textClock.clockTickDisabled, true);
  const lastClockText = textClock.view.text;
  call(TC, 'refreshTime()V', textClock);
  assert.equal(textClock.view.text, lastClockText);

  // RelativeLayout$LayoutParams：规则读写、分组查询、调试与复制
  const RLP = 'Landroid/widget/RelativeLayout$LayoutParams;';
  const ruleParamsObject = vm.allocateRawObject(RLP);
  const ruleParams = new (defOf(RLP).ctor)(vm, ruleParamsObject);
  call(RLP, 'addRule(II)V', ruleParams, [1, 0x7f0a0001]);
  call(RLP, 'addRule(I)V', ruleParams, [3]);
  assert.equal(call(RLP, 'getRule(I)I', ruleParams, [1]), (0x7f0a0001 | 0));
  assert.equal(call(RLP, 'getRule(I)I', ruleParams, [3]), -1);
  const allRules = call(RLP, 'getRules()[I', ruleParams);
  assert.equal(allRules.$data[1], (0x7f0a0001 | 0));
  assert.equal(allRules.$data[3], -1);
  const horizontalRules = call(RLP, 'getRules(I)[I', ruleParams, [1]);
  assert.deepEqual(horizontalRules.$data, [(0x7f0a0001 | 0)]);
  const verticalRules = call(RLP, 'getRules(I)[I', ruleParams, [3]);
  assert.deepEqual(verticalRules.$data, [-1]);
  assert.match(call(RLP, 'debug(Ljava/lang/String;)Ljava/lang/String;', ruleParams, ['m:']), /rightOf=/);
  call(RLP, 'removeRule(I)V', ruleParams, [1]);
  assert.equal(call(RLP, 'getRule(I)I', ruleParams, [1]), 0);
  const copiedParamsObject = vm.allocateRawObject(RLP);
  const copiedParams = new (defOf(RLP).ctor)(vm, copiedParamsObject);
  call(RLP, '<init>(Landroid/widget/RelativeLayout$LayoutParams;)V', copiedParams, [ruleParamsObject]);
  assert.equal(copiedParamsObject.$layoutParams.rules.below, true);

  // ViewGroup$LayoutParams：属性构造、方向解析、尺寸字符串与编码
  const VGLP = 'Landroid/view/ViewGroup$LayoutParams;';
  const lpObject = vm.allocateRawObject(VGLP);
  const layoutParams = new (defOf(VGLP).ctor)(vm, lpObject);
  call(VGLP, '<init>(II)V', layoutParams, [100, -2]);
  assert.equal(layoutParams.width, 100);
  const attrParamsObject = vm.allocateRawObject(VGLP);
  const attrParams = new (defOf(VGLP).ctor)(vm, attrParamsObject);
  call(VGLP, '<init>(Landroid/content/Context;Landroid/util/AttributeSet;)V', attrParams,
    [{ $peer: {} }, { $peer: { layout_width: 200, layout_height: 50 } }]);
  assert.equal(attrParams.width, 200);
  assert.equal(attrParams.height, 50);
  call(VGLP, 'resolveLayoutDirection(I)V', layoutParams, [1]);
  assert.equal(layoutParams.resolvedLayoutDirection, 1);
  assert.equal(stat(VGLP, 'sizeToString(I)Ljava/lang/String;', [-1]), 'MATCH_PARENT');
  assert.equal(stat(VGLP, 'sizeToString(I)Ljava/lang/String;', [-2]), 'WRAP_CONTENT');
  assert.equal(stat(VGLP, 'sizeToString(I)Ljava/lang/String;', [42]), '42');
  assert.match(call(VGLP, 'debug(Ljava/lang/String;)Ljava/lang/String;', layoutParams, ['lp:']), /width=100/);
  const hierarchyEncoder = { $peer: { properties: new Map() } };
  call(VGLP, 'encodeProperties(Landroid/view/ViewHierarchyEncoder;)V', layoutParams, [hierarchyEncoder]);
  assert.equal(hierarchyEncoder.$peer.properties.get('layout:width'), 100);

  // GestureDetector$OnGestureListener：默认回调
  const OGL = 'Landroid/view/GestureDetector$OnGestureListener;';
  const gestureListener = { $peer: {} };
  const motionEvent = { $peer: {} };
  assert.equal(call(OGL, 'onDown(Landroid/view/MotionEvent;)Z', gestureListener, [motionEvent]), false);
  assert.equal(call(OGL, 'onSingleTapUp(Landroid/view/MotionEvent;)Z', gestureListener, [motionEvent]), false);
  assert.equal(call(OGL, 'onScroll(Landroid/view/MotionEvent;Landroid/view/MotionEvent;FF)Z', gestureListener, [motionEvent, motionEvent, 1, 2]), false);
  assert.equal(call(OGL, 'onFling(Landroid/view/MotionEvent;Landroid/view/MotionEvent;FF)Z', gestureListener, [motionEvent, motionEvent, 1, 2]), false);
  call(OGL, 'onShowPress(Landroid/view/MotionEvent;)V', gestureListener, [motionEvent]);
  assert.equal(gestureListener.lastShowPress, motionEvent);
  call(OGL, 'onLongPress(Landroid/view/MotionEvent;)V', gestureListener, [motionEvent]);
  assert.equal(gestureListener.lastLongPress, motionEvent);

  // CameraCharacteristics$Key：四个构造、vendorId 与 native key 缓存
  const CK = 'Landroid/hardware/camera2/CameraCharacteristics$Key;';
  const cameraKeyObject = vm.allocateRawObject(CK);
  const vendorKey = new (defOf(CK).ctor)(vm, cameraKeyObject);
  call(CK, '<init>(Ljava/lang/String;Ljava/lang/Class;J)V', vendorKey, ['com.example.KEY', null, 42]);
  assert.equal(call(CK, 'getName()Ljava/lang/String;', vendorKey), 'com.example.KEY');
  assert.equal(call(CK, 'getVendorId()J', vendorKey), 42n);
  const nativeKey = call(CK, 'getNativeKey()Landroid/hardware/camera2/impl/CameraMetadataNative$Key;', vendorKey);
  assert.equal(nativeKey.$peer.name, 'com.example.KEY');
  assert.equal(nativeKey.$peer.vendorId, 42);
  assert.equal(call(CK, 'getNativeKey()Landroid/hardware/camera2/impl/CameraMetadataNative$Key;', vendorKey), nativeKey);
  const vendorTextKey = new (defOf(CK).ctor)(vm, vm.allocateRawObject(CK));
  call(CK, '<init>(Ljava/lang/String;Ljava/lang/String;Ljava/lang/Class;)V', vendorTextKey, ['com.example.KEY2', '123', null]);
  assert.equal(call(CK, 'getVendorId()J', vendorTextKey), 123n);
  const simpleKey = new (defOf(CK).ctor)(vm, vm.allocateRawObject(CK));
  call(CK, '<init>(Ljava/lang/String;Ljava/lang/Class;)V', simpleKey, ['LENS_FACING', null]);
  assert.equal(call(CK, 'toString()Ljava/lang/String;', simpleKey), 'LENS_FACING');
  const typeRefKey = new (defOf(CK).ctor)(vm, vm.allocateRawObject(CK));
  const typeReference = { $peer: {} };
  call(CK, '<init>(Ljava/lang/String;Landroid/hardware/camera2/utils/TypeReference;)V', typeRefKey, ['T', typeReference]);
  assert.equal(typeRefKey.typeReference, typeReference);

  // Bitmap：默认密度、native 句柄、ashmem 拷贝、NinePatch 内边距与密度换算
  const BM = 'Landroid/graphics/Bitmap;';
  const sourceBitmap = stat(BM, 'createBitmap(IILandroid/graphics/Bitmap$Config;)Landroid/graphics/Bitmap;', [4, 2, null]);
  stat(BM, 'setDefaultDensity(I)V', [320]);
  const defaultDensityBitmap = stat(BM, 'createBitmap(Landroid/graphics/Bitmap;)Landroid/graphics/Bitmap;', [sourceBitmap]);
  assert.equal(call(BM, 'getDensity()I', defaultDensityBitmap.$peer), 320);
  const nativeInstance = call(BM, 'getNativeInstance()J', sourceBitmap.$peer);
  assert.ok(nativeInstance > 0n);
  assert.equal(call(BM, 'getNativeInstance()J', sourceBitmap.$peer), nativeInstance);
  const ashmemBitmap = call(BM, 'createAshmemBitmap()Landroid/graphics/Bitmap;', sourceBitmap.$peer, [], vm);
  assert.notEqual(ashmemBitmap.$peer, sourceBitmap.$peer);
  assert.equal(ashmemBitmap.$peer.width, 4);
  assert.equal(ashmemBitmap.$peer.height, 2);
  assert.equal(ashmemBitmap.$peer.nativeInstance, Number(nativeInstance));
  assert.equal(call(BM, 'getNinePatchInsets()Landroid/graphics/NinePatch$InsetStruct;', sourceBitmap.$peer), null);
  const opticalRect = { $peer: {} };
  call(BM, 'getOpticalInsets(Landroid/graphics/Rect;)V', sourceBitmap.$peer, [opticalRect]);
  assert.deepEqual(opticalRect.$peer, { left: 0, top: 0, right: 0, bottom: 0 });
  const ninePatchInsets = { opticalRect: { left: 1, top: 2, right: 3, bottom: 4 } };
  sourceBitmap.$peer.ninePatchInsets = ninePatchInsets;
  assert.equal(call(BM, 'getNinePatchInsets()Landroid/graphics/NinePatch$InsetStruct;', sourceBitmap.$peer), ninePatchInsets);
  call(BM, 'getOpticalInsets(Landroid/graphics/Rect;)V', sourceBitmap.$peer, [opticalRect]);
  assert.deepEqual(opticalRect.$peer, { left: 1, top: 2, right: 3, bottom: 4 });
  assert.equal(stat(BM, 'scaleFromDensity(III)I', [100, 160, 320]), 200);
  assert.equal(stat(BM, 'scaleFromDensity(III)I', [100, 160, 160]), 100);
  assert.equal(stat(BM, 'scaleFromDensity(III)I', [100, 0, 320]), 100);
  assert.equal(stat(BM, 'scaleFromDensity(III)I', [3, 160, 240]), 5);

  // PackageInfo：长版本号合并、覆盖包标记与 Parcel 写入
  const PI = 'Landroid/content/pm/PackageInfo;';
  const packageInfo = { packageName: 'com.example', versionCode: 5, versionCodeMajor: 2 };
  assert.equal(call(PI, 'getLongVersionCode()J', packageInfo), (2n << 32n) | 5n);
  assert.equal(stat(PI, 'composeLongVersionCode(II)J', [0, 123]), 123n);
  call(PI, 'setLongVersionCode(J)V', packageInfo, [(1n << 32n) | 7n]);
  assert.equal(packageInfo.versionCodeMajor, 1);
  assert.equal(packageInfo.versionCode, 7);
  assert.equal(call(PI, 'getLongVersionCode()J', packageInfo), (1n << 32n) | 7n);
  assert.equal(call(PI, 'isOverlayPackage()Z', packageInfo), 0);
  packageInfo.overlayTarget = 'com.base';
  assert.equal(call(PI, 'isOverlayPackage()Z', packageInfo), 1);
  assert.equal(call(PI, 'isStaticOverlayPackage()Z', packageInfo), 0);
  packageInfo.mOverlayIsStatic = true;
  assert.equal(call(PI, 'isStaticOverlayPackage()Z', packageInfo), 1);
  assert.equal(call(PI, 'describeContents()I', packageInfo), 0);
  const packageInfoParcel = { $peer: { written: [] } };
  call(PI, 'writeToParcel(Landroid/os/Parcel;I)V', packageInfo, [packageInfoParcel, 0]);
  assert.equal(packageInfoParcel.$peer.written.at(-1).kind, 'PackageInfo');
  assert.equal(packageInfoParcel.$peer.written.at(-1).versionCodeMajor, 1);

  // ResolveInfo：组件解析、标签/图标资源回退、自动解析标记与 dump
  const RI = 'Landroid/content/pm/ResolveInfo;';
  const resolveInfo = {};
  call(RI, '<init>()V', resolveInfo);
  assert.equal(call(RI, 'isAutoResolutionAllowed()Z', resolveInfo), 0);
  call(RI, '<init>(Z)V', resolveInfo, [true]);
  assert.equal(call(RI, 'isAutoResolutionAllowed()Z', resolveInfo), 1);
  assert.equal(call(RI, 'getComponentInfo()Landroid/content/pm/ComponentInfo;', resolveInfo), null);
  const componentInfo = { $peer: { name: 'MainActivity', labelRes: 0, icon: 0, applicationInfo: { $peer: { labelRes: 0x7f010001, icon: 0x7f020002 } } } };
  resolveInfo.activityInfo = componentInfo;
  assert.equal(call(RI, 'getComponentInfo()Landroid/content/pm/ComponentInfo;', resolveInfo), componentInfo);
  assert.equal(call(RI, 'resolveLabelResId()I', resolveInfo), 0x7f010001);
  assert.equal(call(RI, 'resolveIconResId()I', resolveInfo), 0x7f020002);
  resolveInfo.labelRes = 0x7f030003;
  resolveInfo.icon = 0x7f040004;
  assert.equal(call(RI, 'resolveLabelResId()I', resolveInfo), 0x7f030003);
  assert.equal(call(RI, 'resolveIconResId()I', resolveInfo), 0x7f040004);
  const dumpLines = [];
  const dumpPrinter = { $peer: { println: (line) => dumpLines.push(line) } };
  call(RI, 'dump(Landroid/util/Printer;Ljava/lang/String;I)V', resolveInfo, [dumpPrinter, '  ', 0]);
  assert.match(dumpLines.join('\n'), /ResolveInfo\{/);
  assert.match(dumpLines.join('\n'), /MainActivity/);
  assert.match(dumpLines.join('\n'), /autoResolutionAllowed=1/);
  const copiedResolveInfo = {};
  call(RI, '<init>(Landroid/content/pm/ResolveInfo;)V', copiedResolveInfo, [resolveInfo]);
  assert.equal(call(RI, 'isAutoResolutionAllowed()Z', copiedResolveInfo), 1);
  assert.equal(call(RI, 'resolveLabelResId()I', copiedResolveInfo), 0x7f030003);

  // LocationListener：位置、列表、flush、状态与 provider 开关状态
  const LL = 'Landroid/location/LocationListener;';
  const locationListener = { $peer: {} };
  const locationA = { $peer: { latitude: 30 } };
  const locationB = { $peer: { latitude: 31 } };
  call(LL, 'onLocationChanged(Landroid/location/Location;)V', locationListener, [locationA]);
  assert.equal(locationListener.lastLocation, locationA);
  call(LL, 'onLocationChanged(Ljava/util/List;)V', locationListener, [vm.newArray('[Landroid/location/Location;', 2, [locationA, locationB])]);
  assert.equal(locationListener.lastLocation, locationB);
  assert.equal(locationListener.lastLocations.length, 2);
  call(LL, 'onFlushComplete(I)V', locationListener, [7]);
  assert.equal(locationListener.lastFlushRequestCode, 7);
  call(LL, 'onStatusChanged(Ljava/lang/String;ILandroid/os/Bundle;)V', locationListener, ['gps', 2, { $peer: {} }]);
  assert.deepEqual(locationListener.lastStatus.provider, 'gps');
  assert.deepEqual(locationListener.lastStatus.status, 2);
  call(LL, 'onProviderEnabled(Ljava/lang/String;)V', locationListener, ['gps']);
  call(LL, 'onProviderEnabled(Ljava/lang/String;)V', locationListener, ['network']);
  assert.deepEqual(locationListener.enabledProviders, ['gps', 'network']);
  call(LL, 'onProviderDisabled(Ljava/lang/String;)V', locationListener, ['gps']);
  assert.deepEqual(locationListener.enabledProviders, ['network']);
  assert.deepEqual(locationListener.disabledProviders, ['gps']);

  // Outline：Rect/RoundRect/Oval/ConvexPath 设置与复制构造
  const OL = 'Landroid/graphics/Outline;';
  const outline = { radius: 0 };
  const outlineRect = { $peer: { left: 1, top: 2, right: 11, bottom: 12 } };
  call(OL, 'setRoundRect(Landroid/graphics/Rect;F)V', outline, [outlineRect, 3]);
  assert.equal(outline.outlineEmpty, false);
  assert.deepEqual(outline.outlineRect, { left: 1, top: 2, right: 11, bottom: 12 });
  assert.equal(outline.outlineRadius, 3);
  call(OL, 'setOval(Landroid/graphics/Rect;)V', outline, [outlineRect]);
  assert.equal(outline.outlineOval, true);
  assert.equal(outline.outlineRadius, 5);
  call(OL, 'setRect(Landroid/graphics/Rect;)V', outline, [outlineRect]);
  assert.equal(outline.outlineOval, false);
  assert.equal(outline.outlineRadius, 0);
  const convexPath = { $peer: { commands: [['M', 0, 0]], bounds: { left: 0, top: 0, right: 5, bottom: 5 } } };
  call(OL, 'setConvexPath(Landroid/graphics/Path;)V', outline, [convexPath]);
  assert.equal(outline.outlinePath, true);
  assert.deepEqual(outline.outlineRect, { left: 0, top: 0, right: 5, bottom: 5 });
  const copiedOutline = {};
  call(OL, '<init>(Landroid/graphics/Outline;)V', copiedOutline, [outline]);
  assert.equal(copiedOutline.outlinePath, true);
  assert.deepEqual(copiedOutline.outlineRect, { left: 0, top: 0, right: 5, bottom: 5 });
  const assignedOutline = {};
  call(OL, 'set(Landroid/graphics/Outline;)V', assignedOutline, [outline]);
  assert.equal(assignedOutline.outlineEmpty, false);
  assert.equal(assignedOutline.outlinePath, true);

  // RippleDrawable：效果色、半径、内边距模式与强制软件渲染
  const RD = 'Landroid/graphics/drawable/RippleDrawable;';
  const rippleDrawable = { rippleColor: null, radius: -1, paddingMode: 0, forceSoftware: false };
  assert.equal(call(RD, 'getEffectColor()Landroid/content/res/ColorStateList;', rippleDrawable), null);
  assert.equal(call(RD, 'getRadius()I', rippleDrawable), -1);
  const rippleColor = { $peer: { color: 0xff00ff00 } };
  call(RD, 'setEffectColor(Landroid/content/res/ColorStateList;)V', rippleDrawable, [rippleColor], vm);
  assert.equal(call(RD, 'getEffectColor()Landroid/content/res/ColorStateList;', rippleDrawable), rippleColor);
  call(RD, 'setPaddingMode(I)V', rippleDrawable, [1]);
  assert.equal(rippleDrawable.paddingMode, 1);
  call(RD, 'setForceSoftware(Z)V', rippleDrawable, [true]);
  assert.equal(rippleDrawable.forceSoftware, true);
  assert.throws(() => call(RD, 'setEffectColor(Landroid/content/res/ColorStateList;)V', rippleDrawable, [null], vm));

  // TypedValue：复杂值编码/解码、尺寸构造与 noisy 换算
  const TV = 'Landroid/util/TypedValue;';
  assert.equal(stat(TV, 'intToComplex(I)I', [1]), 256);
  assert.equal(stat(TV, 'complexToFloat(I)F', [256]), 1);
  assert.equal(stat(TV, 'intToComplex(I)I', [-2]), -512);
  assert.equal(stat(TV, 'complexToFloat(I)F', [-512]), -2);
  const floatComplex = stat(TV, 'floatToComplex(F)I', [1.5]);
  assert.equal(stat(TV, 'complexToFloat(I)F', [floatComplex]), 1.5);
  const tinyComplex = stat(TV, 'floatToComplex(F)I', [0.5]);
  assert.equal(stat(TV, 'complexToFloat(I)F', [tinyComplex]), 0.5);
  const complexPx = stat(TV, 'createComplexDimension(II)I', [16, 1]);
  assert.equal(call(TV, 'getComplexUnit()I', { data: complexPx }), 1);
  assert.equal(stat(TV, 'complexToFloat(I)F', [complexPx]), 16);
  assert.equal(stat(TV, 'complexToDimensionNoisy(ILandroid/util/DisplayMetrics;)F',
    [complexPx, { $peer: { density: 2 } }]), 32);
  const floatDp = stat(TV, 'createComplexDimension(FI)I', [1.5, 1]);
  assert.equal(stat(TV, 'complexToFloat(I)F', [floatDp]), 1.5);
  assert.throws(() => stat(TV, 'intToComplex(I)I', [8388608]));
  assert.throws(() => stat(TV, 'floatToComplex(F)I', [1e9]));
  assert.throws(() => stat(TV, 'createComplexDimension(II)I', [1, 9]));

  // AttributeSet：列表匹配、无符号整数与带默认值的资源读取
  const AS = 'Landroid/util/AttributeSet;';
  const attributeNode = {
    attrs: [
      { name: 'android:gravity', value: 'center', dataType: 0x03, data: 0x11 },
      { name: 'android:count', value: '-5', dataType: 0x10, data: -5 },
      { name: 'android:res', value: null, dataType: 0x01, data: 0x7f010001 },
      { name: 'android:number', value: '42', dataType: 0x10, data: 42 },
    ],
  };
  const attributeSet = { $attrNode: attributeNode };
  const attributeOptions = vm.newArray('[Ljava/lang/String;', 3, ['left', 'center', 'right']);
  assert.equal(call(AS, 'getAttributeListValue(Ljava/lang/String;Ljava/lang/String;[Ljava/lang/String;I)I',
    attributeSet, [null, 'gravity', attributeOptions, 0]), 1);
  assert.equal(call(AS, 'getAttributeListValue(Ljava/lang/String;Ljava/lang/String;[Ljava/lang/String;I)I',
    attributeSet, [null, 'missing', attributeOptions, 2]), 2);
  assert.equal(call(AS, 'getAttributeListValue(I[Ljava/lang/String;I)I', attributeSet, [0, attributeOptions, -1]), 1);
  assert.equal(call(AS, 'getAttributeUnsignedIntValue(Ljava/lang/String;Ljava/lang/String;I)I',
    attributeSet, [null, 'count', 10]), 10);
  assert.equal(call(AS, 'getAttributeUnsignedIntValue(Ljava/lang/String;Ljava/lang/String;I)I',
    attributeSet, [null, 'number', 0]), 42);
  assert.equal(call(AS, 'getAttributeUnsignedIntValue(II)I', attributeSet, [1, 7]), 7);
  assert.equal(call(AS, 'getAttributeUnsignedIntValue(II)I', attributeSet, [3, 0]), 42);
  assert.equal(call(AS, 'getAttributeResourceValue(II)I', attributeSet, [2, 0x0def]), 0x7f010001);
  assert.equal(call(AS, 'getAttributeResourceValue(II)I', attributeSet, [0, 0x0def]), 0x0def);

  // SystemProperties：可写属性、Handle 读取、变更回调与 SHA-1 摘要
  const SP = 'Landroid/os/SystemProperties;';
  stat(SP, 'set(Ljava/lang/String;Ljava/lang/String;)V', ['debug.test.p', 'hello']);
  stat(SP, 'set(Ljava/lang/String;Ljava/lang/String;)V', ['debug.test.i', '42']);
  stat(SP, 'set(Ljava/lang/String;Ljava/lang/String;)V', ['debug.test.b', 'true']);
  assert.equal(stat(SP, 'get(Ljava/lang/String;)Ljava/lang/String;', ['debug.test.p']), 'hello');
  const stringHandle = stat(SP, 'find(Ljava/lang/String;)Landroid/os/SystemProperties$Handle;', ['debug.test.p']);
  assert.equal(call('Landroid/os/SystemProperties$Handle;', 'get()Ljava/lang/String;', stringHandle.$peer), 'hello');
  const intHandle = stat(SP, 'find(Ljava/lang/String;)Landroid/os/SystemProperties$Handle;', ['debug.test.i']);
  assert.equal(call('Landroid/os/SystemProperties$Handle;', 'getInt(I)I', intHandle.$peer, [0]), 42);
  assert.equal(call('Landroid/os/SystemProperties$Handle;', 'getLong(J)J', intHandle.$peer, [0n]), 42n);
  const boolHandle = stat(SP, 'find(Ljava/lang/String;)Landroid/os/SystemProperties$Handle;', ['debug.test.b']);
  assert.equal(call('Landroid/os/SystemProperties$Handle;', 'getBoolean(Z)Z', boolHandle.$peer, [false]), 1);
  assert.equal(stat(SP, 'find(Ljava/lang/String;)Landroid/os/SystemProperties$Handle;', ['debug.test.missing']), null);
  const runnableDef = new NativeClassDef('Ltest/SysPropRunnable;', {
    methods: { 'run()V': (self) => { self.runs = (self.runs || 0) + 1; } },
  });
  vm.registry.registerNative(runnableDef);
  const runnable = vm.allocateRawObject('Ltest/SysPropRunnable;');
  stat(SP, 'addChangeCallback(Ljava/lang/Runnable;)V', [runnable]);
  stat(SP, 'reportSyspropChanged()V');
  assert.equal(runnable.runs, 1);
  stat(SP, 'removeChangeCallback(Ljava/lang/Runnable;)V', [runnable]);
  stat(SP, 'reportSyspropChanged()V');
  assert.equal(runnable.runs, 1);
  const digestKeys = vm.newArray('[Ljava/lang/String;', 2, ['debug.test.p', 'debug.test.i']);
  assert.equal(stat(SP, 'digestOf([Ljava/lang/String;)Ljava/lang/String;', [digestKeys]),
    'f32056e9267c6436d6d697a44f343be6a702b5b0');

  // Gravity：带偏移的 apply、applyDisplay 边界修正与 toString
  const GR = 'Landroid/view/Gravity;';
  const gravityContainer = { $peer: { left: 0, top: 0, right: 100, bottom: 200 } };
  const gravityOut = { $peer: {} };
  stat(GR, 'apply(IIILandroid/graphics/Rect;IILandroid/graphics/Rect;)V',
    [0x55, 20, 10, gravityContainer, 5, 6, gravityOut]);
  assert.deepEqual(gravityOut.$peer, { left: 85, top: 196, right: 105, bottom: 206 });
  const gravityDirOut = { $peer: {} };
  stat(GR, 'apply(IIILandroid/graphics/Rect;IILandroid/graphics/Rect;I)V',
    [0x00800003, 20, 10, gravityContainer, 0, 0, gravityDirOut, 1]);
  assert.equal(gravityDirOut.$peer.left, 80);
  const displayRect = { $peer: { left: 0, top: 0, right: 100, bottom: 100 } };
  const inoutRect = { $peer: { left: -10, top: -10, right: 20, bottom: 20 } };
  stat(GR, 'applyDisplay(ILandroid/graphics/Rect;Landroid/graphics/Rect;)V', [0, displayRect, inoutRect]);
  assert.deepEqual(inoutRect.$peer, { left: 0, top: 0, right: 30, bottom: 30 });
  const clippedRect = { $peer: { left: -5, top: -5, right: 50, bottom: 120 } };
  stat(GR, 'applyDisplay(ILandroid/graphics/Rect;Landroid/graphics/Rect;I)V',
    [0x10000000, displayRect, clippedRect, 0]);
  assert.equal(clippedRect.$peer.top, 0);
  assert.equal(clippedRect.$peer.bottom, 100);
  assert.equal(stat(GR, 'toString(I)Ljava/lang/String;', [0x11]), 'CENTER');
  assert.equal(stat(GR, 'toString(I)Ljava/lang/String;', [0]), 'NO GRAVITY');
  assert.equal(stat(GR, 'toString(I)Ljava/lang/String;', [0x30 | 0x03]), 'TOP LEFT CENTER');
  assert.equal(stat(GR, 'toString(I)Ljava/lang/String;', [0x00800003]), 'START CENTER_HORIZONTAL');
  assert.equal(stat(GR, 'toString(I)Ljava/lang/String;', [0x10000000]), 'NO GRAVITY DISPLAY_CLIP_VERTICAL');

  // FragmentManager：回退栈 pop 语义、监听器与 openTransaction
  const FM = 'Landroid/app/FragmentManager;';
  const fragmentManager = {
    backStack: [{ id: 1, name: 'a' }, { id: 2, name: 'b' }, { id: 3, name: 'c' }],
    backStackListeners: [],
  };
  const backStackListenerDef = new NativeClassDef('Ltest/BackStackListener;', {
    methods: { 'onBackStackChanged()V': (self) => { self.changes = (self.changes || 0) + 1; } },
  });
  vm.registry.registerNative(backStackListenerDef);
  const backStackListener = vm.allocateRawObject('Ltest/BackStackListener;');
  call(FM, 'addOnBackStackChangedListener(Landroid/app/FragmentManager$OnBackStackChangedListener;)V',
    fragmentManager, [backStackListener]);
  assert.equal(call(FM, 'popBackStackImmediate(II)Z', fragmentManager, [2, 0]), true);
  assert.deepEqual(fragmentManager.backStack.map((entry) => entry.id), [1, 2]);
  assert.equal(backStackListener.changes, 1);
  call(FM, 'popBackStack(II)V', fragmentManager, [2, 1]);
  assert.deepEqual(fragmentManager.backStack.map((entry) => entry.id), [1]);
  assert.equal(backStackListener.changes, 2);
  fragmentManager.beginTransaction = () => 'transaction';
  assert.equal(call(FM, 'openTransaction()Landroid/app/FragmentTransaction;', fragmentManager), 'transaction');
  call(FM, 'removeOnBackStackChangedListener(Landroid/app/FragmentManager$OnBackStackChangedListener;)V',
    fragmentManager, [backStackListener]);
  call(FM, 'popBackStack()V', fragmentManager);
  assert.equal(fragmentManager.backStack.length, 0);
  assert.equal(backStackListener.changes, 2);
  assert.equal(call(FM, 'popBackStackImmediate(II)Z', fragmentManager, [1, 0]), false);

  // WebChromeClient：数据库/缓存配额回调、JS 超时、历史与文件选择
  const WCC = 'Landroid/webkit/WebChromeClient;';
  const chromeClient = {};
  assert.equal(call(WCC, 'onJsTimeout()Z', chromeClient), 1);
  const quotaUpdaterDef = new NativeClassDef('Ltest/QuotaUpdater;', {
    methods: { 'updateQuota(J)V': (self, [quota]) => { self.quota = quota; } },
  });
  vm.registry.registerNative(quotaUpdaterDef);
  const quotaUpdater = vm.allocateRawObject('Ltest/QuotaUpdater;');
  call(WCC, 'onExceededDatabaseQuota(Ljava/lang/String;Ljava/lang/String;JJJLandroid/webkit/WebStorage$QuotaUpdater;)V',
    chromeClient, ['https://example.com', 'db1', 100n, 200n, 150n, quotaUpdater]);
  assert.equal(chromeClient.lastDatabaseQuotaRequest.quota, 200n);
  assert.equal(quotaUpdater.quota, 200n);
  call(WCC, 'onReachedMaxAppCacheSize(JJLandroid/webkit/WebStorage$QuotaUpdater;)V',
    chromeClient, [1024n, 4096n, quotaUpdater]);
  assert.equal(chromeClient.lastAppCacheQuotaRequest.totalUsedQuota, 4096n);
  assert.equal(quotaUpdater.quota, 4096n);
  const valueCallbackDef = new NativeClassDef('Ltest/ValueCallback;', {
    methods: { 'onReceiveValue(Ljava/lang/Object;)V': (self, [value]) => { self.value = value; } },
  });
  vm.registry.registerNative(valueCallbackDef);
  const historyCallback = vm.allocateRawObject('Ltest/ValueCallback;');
  const history = vm.newArray('[Ljava/lang/String;', 1, ['https://example.com']);
  chromeClient.visitedHistory = history;
  call(WCC, 'getVisitedHistory(Landroid/webkit/ValueCallback;)V', chromeClient, [historyCallback]);
  assert.equal(historyCallback.value, history);
  const chooserCallback = vm.allocateRawObject('Ltest/ValueCallback;');
  call(WCC, 'openFileChooser(Landroid/webkit/ValueCallback;Ljava/lang/String;Ljava/lang/String;)V',
    chromeClient, [chooserCallback, 'image/*', 'camera']);
  assert.equal(chooserCallback.value, null);
  assert.equal(chromeClient.lastFileChooserRequest.acceptType, 'image/*');

  // Switch：异步资源设置返回真实 Runnable、按钮状态描述
  const SW = 'Landroid/widget/Switch;';
  const switchPeer = { view: { checked: true }, textOn: 'YES', textOff: 'NO' };
  assert.equal(call(SW, 'getButtonStateDescription()Ljava/lang/CharSequence;', switchPeer), 'YES');
  switchPeer.view.checked = false;
  assert.equal(call(SW, 'getButtonStateDescription()Ljava/lang/CharSequence;', switchPeer), 'NO');
  const trackRunnable = call(SW, 'setTrackResourceAsync(I)Ljava/lang/Runnable;', switchPeer, [0]);
  trackRunnable.$peer.run();
  assert.equal(switchPeer.trackDrawable, null);
  const trackIcon = { $peer: { drawable: 'track-drawable' } };
  const trackIconRunnable = call(SW, 'setTrackIconAsync(Landroid/graphics/drawable/Icon;)Ljava/lang/Runnable;', switchPeer, [trackIcon]);
  trackIconRunnable.$peer.run();
  assert.equal(switchPeer.trackIcon, trackIcon);
  assert.equal(switchPeer.trackDrawable, 'track-drawable');
  const thumbIconRunnable = call(SW, 'setThumbIconAsync(Landroid/graphics/drawable/Icon;)Ljava/lang/Runnable;', switchPeer,
    [{ $peer: { drawable: 'thumb-drawable' } }]);
  thumbIconRunnable.$peer.run();
  assert.equal(switchPeer.thumbDrawable, 'thumb-drawable');
  const thumbRunnable = call(SW, 'setThumbResourceAsync(I)Ljava/lang/Runnable;', switchPeer, [0]);
  thumbRunnable.$peer.run();
  assert.equal(switchPeer.thumbDrawable, null);

  // Scroller：flywheel 构造、fling、速度与最终坐标
  const SC = 'Landroid/widget/Scroller;';
  const scroller = {};
  call(SC, '<init>(Landroid/content/Context;Landroid/view/animation/Interpolator;Z)V', scroller, [null, null, true]);
  assert.equal(call(SC, 'isFinished()Z', scroller), true);
  assert.equal(scroller.scrollerFlywheel, true);
  call(SC, 'fling(IIIIIIII)V', scroller, [0, 0, 100, 0, -1000, 1000, -1000, 1000]);
  assert.equal(call(SC, 'getFinalX()I', scroller), 25);
  assert.equal(call(SC, 'isFinished()Z', scroller), false);
  assert.ok(call(SC, 'getCurrVelocity()F', scroller) > 0);
  call(SC, 'setFinalX(I)V', scroller, [500]);
  call(SC, 'setFinalY(I)V', scroller, [300]);
  assert.equal(call(SC, 'getFinalX()I', scroller), 500);
  assert.equal(call(SC, 'getFinalY()I', scroller), 300);
  assert.equal(call(SC, 'isFinished()Z', scroller), false);
  call(SC, 'forceFinished(Z)V', scroller, [true]);
  assert.equal(call(SC, 'getCurrVelocity()F', scroller), 0);

  // FrameLayout：默认/属性 LayoutParams 与 measureAllChildren
  const FL = 'Landroid/widget/FrameLayout;';
  const frameParams = call(FL, 'generateDefaultLayoutParams()Landroid/widget/FrameLayout$LayoutParams;', {}, [], vm);
  assert.equal(frameParams.$layoutParams.width, -1);
  assert.equal(frameParams.$layoutParams.height, -1);
  assert.equal(frameParams.$layoutParams.gravity, -1);
  const frameAttrs = {
    $attrNode: {
      attrs: [
        { name: 'android:layout_width', value: '120', dataType: 0x10, data: 120 },
        { name: 'android:layout_height', value: '48', dataType: 0x10, data: 48 },
      ],
    },
  };
  const frameAttrParams = call(FL, 'generateLayoutParams(Landroid/util/AttributeSet;)Landroid/widget/FrameLayout$LayoutParams;',
    {}, [frameAttrs], vm);
  assert.equal(frameAttrParams.$layoutParams.width, 120);
  assert.equal(frameAttrParams.$layoutParams.height, 48);
  const frameLayout = { measureAllChildren: false };
  call(FL, 'setMeasureAllChildren(Z)V', frameLayout, [true]);
  assert.equal(call(FL, 'getMeasureAllChildren()Z', frameLayout), 1);
  assert.equal(call(FL, 'getConsiderGoneChildrenWhenMeasuring()Z', frameLayout), 1);

  // VelocityTracker：策略 id、最小二乘估计器与生命周期
  const VT = 'Landroid/view/VelocityTracker;';
  const lsqTracker = stat(VT, 'obtain(Ljava/lang/String;)Landroid/view/VelocityTracker;', ['lsq2']);
  assert.equal(call(VT, 'getStrategyId()I', lsqTracker.$peer), 2);
  const intTracker = stat(VT, 'obtain(I)Landroid/view/VelocityTracker;', [7]);
  assert.equal(call(VT, 'getStrategyId()I', intTracker.$peer), 7);
  const defaultTracker = stat(VT, 'obtain(Ljava/lang/String;)Landroid/view/VelocityTracker;', ['unknown']);
  assert.equal(call(VT, 'getStrategyId()I', defaultTracker.$peer), 2);
  const trackerPeer = { samples: [], xVelocity: 0, yVelocity: 0, strategy: 2 };
  call(VT, 'addMovement(Landroid/view/MotionEvent;)V', trackerPeer, [{ $peer: { eventTime: 100, x: 0, y: 0 } }]);
  call(VT, 'addMovement(Landroid/view/MotionEvent;)V', trackerPeer, [{ $peer: { eventTime: 200, x: 100, y: 50 } }]);
  const estimator = { $peer: {} };
  assert.equal(call(VT, 'getEstimator(ILandroid/view/VelocityTracker$Estimator;)Z', trackerPeer, [0, estimator]), true);
  assert.equal(estimator.$peer.degree, 1);
  assert.equal(estimator.$peer.confidence, 1);
  assert.ok(Math.abs(estimator.$peer.xCoeff[1] - 1000) < 1e-6);
  assert.ok(Math.abs(estimator.$peer.yCoeff[1] - 500) < 1e-6);
  call(VT, 'finalize()V', trackerPeer);
  assert.equal(call(VT, 'getEstimator(ILandroid/view/VelocityTracker$Estimator;)Z', trackerPeer, [0, estimator]), false);

  // ComponentName：短字符串拼装、打印与 proto dump
  const CN = 'Landroid/content/ComponentName;';
  const component = { pkg: 'com.example', cls: 'com.example.MainActivity' };
  assert.equal(stat(CN, 'flattenToShortString(Landroid/content/ComponentName;)Ljava/lang/String;', [component]),
    'com.example/.MainActivity');
  assert.equal(stat(CN, 'flattenToShortString(Landroid/content/ComponentName;)Ljava/lang/String;', [null]), null);
  const stringBuilder = { $peer: { parts: [] } };
  call(CN, 'appendShortString(Ljava/lang/StringBuilder;)V', component, [stringBuilder]);
  assert.deepEqual(stringBuilder.$peer.parts, ['com.example', '/', '.MainActivity']);
  const staticBuilder = { $peer: { parts: [] } };
  stat(CN, 'appendShortString(Ljava/lang/StringBuilder;Ljava/lang/String;Ljava/lang/String;)V',
    [staticBuilder, 'com.example', 'com.example.Other']);
  assert.deepEqual(staticBuilder.$peer.parts, ['com.example', '/', '.Other']);
  const printerDef = new NativeClassDef('Ltest/PrintWriter;', {
    methods: { 'print(Ljava/lang/String;)V': (self, [text]) => { self.text = text; } },
  });
  vm.registry.registerNative(printerDef);
  const shortPrinter = vm.allocateRawObject('Ltest/PrintWriter;');
  stat(CN, 'printShortString(Ljava/io/PrintWriter;Ljava/lang/String;Ljava/lang/String;)V',
    [shortPrinter, 'com.example', 'com.example.MainActivity']);
  assert.equal(shortPrinter.text, 'com.example/.MainActivity');
  const componentProto = { $peer: {} };
  call(CN, 'dumpDebug(Landroid/util/proto/ProtoOutputStream;J)V', component, [componentProto, 0x10n]);
  assert.equal(componentProto.$peer.written[0].packageName, 'com.example');
  assert.equal(componentProto.$peer.written[0].className, 'com.example.MainActivity');

  // DownloadManager$Request：构造与网络/充电/空闲约束
  const DMR = 'Landroid/app/DownloadManager$Request;';
  const downloadRequest = { headers: new Map(), $object: null, uri: null };
  const requestUri = { $peer: { path: 'https://example.com/a.bin' } };
  call(DMR, '<init>(Landroid/net/Uri;)V', downloadRequest, [requestUri]);
  assert.equal(downloadRequest.uri, requestUri);
  assert.equal(call(DMR, 'setShowRunningNotification(Z)Landroid/app/DownloadManager$Request;', downloadRequest, [false]), downloadRequest);
  assert.equal(downloadRequest.showRunningNotification, false);
  assert.equal(call(DMR, 'setAllowedNetworkTypes(I)Landroid/app/DownloadManager$Request;', downloadRequest, [2]), downloadRequest);
  assert.equal(downloadRequest.allowedNetworkTypes, 2);
  call(DMR, 'setRequiresCharging(Z)Landroid/app/DownloadManager$Request;', downloadRequest, [true]);
  assert.equal(downloadRequest.requiresCharging, true);
  call(DMR, 'setRequiresDeviceIdle(Z)Landroid/app/DownloadManager$Request;', downloadRequest, [true]);
  assert.equal(downloadRequest.requiresDeviceIdle, true);

  // SpannableString：带 span 拷贝、valueOf、removeSpan 与 subSequence 裁剪
  const SS = 'Landroid/text/SpannableString;';
  const copySpan = { $descriptor: 'Ltest/PlainSpan;' };
  const noCopySpan = { $descriptor: 'Landroid/text/NoCopySpan;' };
  const spanSource = vm.allocateRawObject(SS);
  spanSource.$peer = {
    text: 'hello',
    spans: [
      { span: copySpan, start: 0, end: 2, flags: 1 },
      { span: noCopySpan, start: 1, end: 4, flags: 0 },
    ],
  };
  const copiedSpannable = {};
  call(SS, '<init>(Ljava/lang/CharSequence;Z)V', copiedSpannable, [spanSource, true]);
  assert.equal(copiedSpannable.text, 'hello');
  assert.equal(copiedSpannable.spans.length, 1);
  assert.equal(copiedSpannable.spans[0].span, copySpan);
  const allCopied = {};
  call(SS, '<init>(Ljava/lang/CharSequence;Z)V', allCopied, [spanSource, false]);
  assert.equal(allCopied.spans.length, 2);
  const stringValue = stat(SS, 'valueOf(Ljava/lang/CharSequence;)Landroid/text/SpannableString;', ['world']);
  assert.equal(stringValue.$peer.text, 'world');
  assert.equal(stat(SS, 'valueOf(Ljava/lang/CharSequence;)Landroid/text/SpannableString;', [spanSource]), spanSource);
  assert.equal(stat(SS, 'valueOf(Ljava/lang/CharSequence;)Landroid/text/SpannableString;', [null]), null);
  call(SS, 'removeSpan(Ljava/lang/Object;)V', copiedSpannable, [copySpan]);
  assert.equal(copiedSpannable.spans.length, 0);
  const subsequence = call(SS, 'subSequence(II)Ljava/lang/CharSequence;', spanSource.$peer, [1, 4], vm);
  assert.equal(subsequence.$peer.text, 'ell');
  assert.equal(subsequence.$peer.spans.length, 2);
  assert.equal(subsequence.$peer.spans[0].start, 0);
  assert.equal(subsequence.$peer.spans[0].end, 1);
  assert.equal(subsequence.$peer.spans[1].start, 0);
  assert.equal(subsequence.$peer.spans[1].end, 3);

  // HandlerThread：Looper 准备、线程 Handler 与 quit 返回值
  const HT = 'Landroid/os/HandlerThread;';
  const handlerThread = { name: 'worker' };
  call(HT, 'start()V', handlerThread, [], vm);
  assert.ok(handlerThread.looper);
  call(HT, 'onLooperPrepared()V', handlerThread);
  assert.equal(handlerThread.looperPrepared, true);
  const threadHandler = call(HT, 'getThreadHandler()Landroid/os/Handler;', handlerThread, [], vm);
  assert.equal(threadHandler.$peer.queue, vm.messageQueue);
  assert.equal(call(HT, 'quit()Z', handlerThread), true);
  assert.equal(handlerThread.looper, null);
  assert.equal(call(HT, 'quitSafely()Z', handlerThread), true);

  // Chronometer：format/监听器、setStarted 与彩蛋 URL
  const CH = 'Landroid/widget/Chronometer;';
  const clockTexts = [];
  const chronometer = {
    view: { setText: (text) => clockTexts.push(text), invalidate: () => {} },
    base: Date.now() - 2000,
  };
  call(CH, 'setFormat(Ljava/lang/String;)V', chronometer, ['%s s']);
  assert.equal(call(CH, 'getFormat()Ljava/lang/String;', chronometer), '%s s');
  const tickListener = { $peer: {} };
  call(CH, 'setOnChronometerTickListener(Landroid/widget/Chronometer$OnChronometerTickListener;)V', chronometer, [tickListener]);
  assert.equal(call(CH, 'getOnChronometerTickListener()Landroid/widget/Chronometer$OnChronometerTickListener;', chronometer), tickListener);
  call(CH, 'setStarted(Z)V', chronometer, [true]);
  assert.equal(chronometer.started, true);
  assert.equal(chronometer.running, true);
  assert.ok(clockTexts.length >= 1);
  call(CH, 'setStarted(Z)V', chronometer, [false]);
  assert.equal(chronometer.running, false);
  assert.equal(call(CH, 'isTheFinalCountDown()Z', chronometer), 1);
  assert.equal(chronometer.finalCountDownUrl, 'https://youtu.be/9jK-NcRmVcw');

  // CompoundButton：状态文案、默认状态描述与异步按钮图标
  const CB = 'Landroid/widget/CompoundButton;';
  const buttonView = { checked: true, invalidate: () => {} };
  const compoundButton = {
    view: buttonView,
    object: { $fields: new Map([['Landroid/widget/CompoundButton;->mChecked:Z', true]]) },
  };
  assert.equal(call(CB, 'getButtonStateDescription()Ljava/lang/CharSequence;', compoundButton), 'On');
  call(CB, 'setDefaultStateDescription()V', compoundButton);
  assert.equal(buttonView.stateDescription, 'On');
  compoundButton.object.$fields.set('Landroid/widget/CompoundButton;->mChecked:Z', false);
  buttonView.checked = false;
  assert.equal(call(CB, 'getButtonStateDescription()Ljava/lang/CharSequence;', compoundButton), 'Off');
  call(CB, 'setDefaultStateDescription()V', compoundButton);
  assert.equal(buttonView.stateDescription, 'Off');
  const buttonResourceRunnable = call(CB, 'setButtonDrawableAsync(I)Ljava/lang/Runnable;', compoundButton, [0], vm);
  buttonResourceRunnable.$peer.run();
  assert.equal(buttonView.buttonDrawable, null);
  const buttonIcon = { $peer: { drawable: 'button-icon' } };
  const buttonIconRunnable = call(CB, 'setButtonIconAsync(Landroid/graphics/drawable/Icon;)Ljava/lang/Runnable;', compoundButton, [buttonIcon], vm);
  buttonIconRunnable.$peer.run();
  assert.equal(buttonView.buttonDrawable, 'button-icon');
  assert.equal(buttonView.buttonIcon, buttonIcon);

  // EdgeEffect：拉拽距离、释放/吸收、blendMode 与尺寸
  const EE = 'Landroid/widget/EdgeEffect;';
  const edgeEffect = { distance: 0, height: 100, width: 20, finished: true };
  assert.equal(call(EE, 'onPullDistance(FF)F', edgeEffect, [10, 0]), 10);
  assert.equal(call(EE, 'getDistance()F', edgeEffect), 10);
  assert.equal(call(EE, 'isFinished()Z', edgeEffect), 0);
  assert.equal(call(EE, 'onPullDistance(FF)F', edgeEffect, [-30, 0]), -10);
  assert.equal(call(EE, 'getDistance()F', edgeEffect), 0);
  assert.equal(call(EE, 'isFinished()Z', edgeEffect), 1);
  call(EE, 'onPull(F)V', edgeEffect, [15]);
  assert.equal(call(EE, 'getDistance()F', edgeEffect), 15);
  call(EE, 'onRelease()V', edgeEffect);
  assert.equal(call(EE, 'getDistance()F', edgeEffect), 0);
  call(EE, 'onAbsorb(I)V', edgeEffect, [100]);
  assert.equal(call(EE, 'getDistance()F', edgeEffect), 50);
  const edgeBlendMode = { $peer: { name: 'SRC_OVER' } };
  call(EE, 'setBlendMode(Landroid/graphics/BlendMode;)V', edgeEffect, [edgeBlendMode]);
  assert.equal(call(EE, 'getBlendMode()Landroid/graphics/BlendMode;', edgeEffect), edgeBlendMode);
  call(EE, 'setSize(II)V', edgeEffect, [30, 200]);
  assert.equal(call(EE, 'getMaxHeight()I', edgeEffect), 100);
  call(EE, 'finish()V', edgeEffect);
  assert.equal(call(EE, 'isFinished()Z', edgeEffect), 1);

  // ImageView：异步资源/URI/Icon 与 Xfermode
  const IV = 'Landroid/widget/ImageView;';
  const imageView = { view: { drawable: null, invalidate: () => {} } };
  const imageResourceRunnable = call(IV, 'setImageResourceAsync(I)Ljava/lang/Runnable;', imageView, [0], vm);
  imageResourceRunnable.$peer.run();
  assert.equal(imageView.view.drawable, null);
  const imageUriRunnable = call(IV, 'setImageURIAsync(Landroid/net/Uri;)Ljava/lang/Runnable;', imageView,
    [{ $peer: { path: 'https://example.com/a.png' } }], vm);
  imageUriRunnable.$peer.run();
  assert.equal(imageView.view.drawable, null);
  const imageIcon = { $peer: { drawable: 'image-icon' } };
  const imageIconRunnable = call(IV, 'setImageIconAsync(Landroid/graphics/drawable/Icon;)Ljava/lang/Runnable;', imageView, [imageIcon], vm);
  imageIconRunnable.$peer.run();
  assert.equal(imageView.view.drawable, 'image-icon');
  assert.equal(imageView.view.imageIcon, imageIcon);
  const xfermode = { $peer: { name: 'PorterDuffXfermode' } };
  call(IV, 'setXfermode(Landroid/graphics/Xfermode;)V', imageView, [xfermode]);
  assert.equal(imageView.view.imageXfermode, xfermode);

  // Adapter：item/id/view 复用与 autofill 选项
  const AD = 'Landroid/widget/Adapter;';
  const adapterItems = [{ id: 7, name: 'a' }, { id: 9, name: 'b' }];
  const adapter = { items: adapterItems };
  assert.equal(call(AD, 'getItem(I)Ljava/lang/Object;', adapter, [1]), adapterItems[1]);
  assert.equal(call(AD, 'getItemId(I)J', adapter, [0]), 7n);
  const convertView = { $peer: { reused: true } };
  assert.equal(call(AD, 'getView(ILandroid/view/View;Landroid/view/ViewGroup;)Landroid/view/View;', adapter,
    [0, convertView, null]), convertView);
  assert.equal(call(AD, 'getView(ILandroid/view/View;Landroid/view/ViewGroup;)Landroid/view/View;', adapter,
    [0, null, null]), null);
  const creatingAdapter = { createView: (position) => ({ $peer: { position } }) };
  const createdView = call(AD, 'getView(ILandroid/view/View;Landroid/view/ViewGroup;)Landroid/view/View;',
    creatingAdapter, [3, null, null], vm);
  assert.equal(createdView.$peer.position, 3);
  assert.equal(call(AD, 'getAutofillOptions()[Ljava/lang/CharSequence;', adapter), null);

  // AbsListView：选择器绘制、RemoteViews 适配器与交互处理器
  const ALV = 'Landroid/widget/AbsListView;';
  const selectorView = { selectorRect: { left: 0, top: 0, right: 10, bottom: 10 } };
  const absListView = { view: selectorView };
  assert.equal(call(ALV, 'shouldDrawSelector()Z', absListView), 1);
  selectorView.selectorRect = { left: 5, top: 5, right: 5, bottom: 5 };
  assert.equal(call(ALV, 'shouldDrawSelector()Z', absListView), 0);
  const remoteIntent = { $peer: { action: 'android.intent.action.VIEW' } };
  const remoteRunnable = call(ALV, 'setRemoteViewsAdapterAsync(Landroid/content/Intent;)Ljava/lang/Runnable;',
    absListView, [remoteIntent], vm);
  remoteRunnable.$peer.run();
  assert.equal(selectorView.remoteAdapterIntent, remoteIntent);
  call(ALV, 'setRemoteViewsAdapter(Landroid/content/Intent;Z)V', absListView, [remoteIntent, true], vm);
  assert.equal(selectorView.remoteAdapter.$peer.intent, remoteIntent);
  assert.equal(selectorView.remoteAdapter.$peer.isAsync, true);
  const interactionHandler = { $peer: {} };
  call(ALV, 'setRemoteViewsInteractionHandler(Landroid/widget/RemoteViews$InteractionHandler;)V',
    absListView, [interactionHandler]);
  assert.equal(selectorView.remoteAdapter.$peer.interactionHandler, interactionHandler);

  // ListView：recycleOnMeasure、Header 包装与数据集通知
  const LV = 'Landroid/widget/ListView;';
  assert.equal(call(LV, 'recycleOnMeasure()Z', {}), 1);
  const wrappedAdapter = call(LV, 'wrapHeaderListAdapterInternal(Ljava/util/ArrayList;Ljava/util/ArrayList;Landroid/widget/ListAdapter;)Landroid/widget/HeaderViewListAdapter;',
    {}, [[1], [2], 'base-adapter'], vm);
  assert.deepEqual(wrappedAdapter.$peer.headers, [1]);
  assert.deepEqual(wrappedAdapter.$peer.footers, [2]);
  assert.equal(wrappedAdapter.$peer.wrapped, 'base-adapter');
  const listView = { view: { adapter: 'adapter', headerViews: ['h'], footerViews: ['f'] } };
  call(LV, 'wrapHeaderListAdapterInternal()V', listView, [], vm);
  assert.equal(listView.view.wrappedAdapter.$peer.wrapped, 'adapter');
  const dataSetObserverDef = new NativeClassDef('Ltest/DataSetObserver;', {
    methods: { 'onChanged()V': (self) => { self.changes = (self.changes || 0) + 1; } },
  });
  vm.registry.registerNative(dataSetObserverDef);
  const dataSetObserver = vm.allocateRawObject('Ltest/DataSetObserver;');
  listView.view.$dataSetObservers = [dataSetObserver];
  call(LV, 'dispatchDataSetObserverOnChangedInternal()V', listView, [], vm);
  assert.equal(dataSetObserver.changes, 1);
  assert.equal(listView.view.$dataSetVersion, 1);

  // ClipboardManager：带包名写入、ClipDescription 与来源
  const CM = 'Landroid/content/ClipboardManager;';
  const clipboardManager = {};
  call(CM, '<init>(Landroid/content/Context;Landroid/os/Handler;)V', clipboardManager, [null, null]);
  const clipData = stat('Landroid/content/ClipData;', 'newPlainText(Ljava/lang/CharSequence;Ljava/lang/CharSequence;)Landroid/content/ClipData;',
    ['label', 'hello clipboard']);
  call(CM, 'setPrimaryClipAsPackage(Landroid/content/ClipData;Ljava/lang/String;)V',
    clipboardManager, [clipData, 'com.example.source']);
  assert.equal(clipboardManager.clip, clipData);
  assert.equal(call(CM, 'getPrimaryClipSource()Ljava/lang/String;', clipboardManager), 'com.example.source');
  const clipDescription = call(CM, 'getPrimaryClipDescription()Landroid/content/ClipDescription;', clipboardManager, [], vm);
  assert.notEqual(clipDescription, clipData.$peer.$description);
  assert.deepEqual(clipDescription.$peer.$mimeTypes, ['text/plain']);
  assert.equal(clipDescription.$peer.$label, 'label');

  // RadialGradient：int/long 颜色与 focal 构造
  const RG = 'Landroid/graphics/RadialGradient;';
  const radialInt = {};
  call(RG, '<init>(FFF[I[FLandroid/graphics/Shader$TileMode;)V', radialInt,
    [10, 20, 30, vm.newArray('[I', 2, [0xff000000, 0xffffffff]),
      vm.newArray('[F', 2, [numberToFloatBits(0), numberToFloatBits(1)]), null]);
  assert.equal(radialInt.cx, 10);
  assert.equal(radialInt.cy, 20);
  assert.equal(radialInt.radius, 30);
  assert.deepEqual(radialInt.colors, [0xff000000 | 0, 0xffffffff | 0]);
  assert.deepEqual(radialInt.positions, [0, 1]);
  const radialLong = {};
  call(RG, '<init>(FFF[J[FLandroid/graphics/Shader$TileMode;)V', radialLong,
    [1, 2, 3, vm.newArray('[J', 2, [0x11223344n, 0xff00ff00n]),
      vm.newArray('[F', 2, [numberToFloatBits(0), numberToFloatBits(1)]), null]);
  assert.deepEqual(radialLong.colors, [0x11223344, 0xff00ff00]);
  const radialFocal = {};
  call(RG, '<init>(FFFFFF[J[FLandroid/graphics/Shader$TileMode;)V', radialFocal,
    [5, 6, 7, 8, 9, 10, vm.newArray('[J', 1, [0xff0000ffn]), vm.newArray('[F', 1, [numberToFloatBits(0)]), null]);
  assert.equal(radialFocal.focalX, 8);
  assert.equal(radialFocal.focalY, 9);
  assert.equal(radialFocal.focalRadius, 10);
  assert.deepEqual(radialFocal.colors, [0xff0000ff]);
  const radialTwoLong = {};
  call(RG, '<init>(FFFJJLandroid/graphics/Shader$TileMode;)V', radialTwoLong, [1, 2, 3, 0xffff0000n, 0xff00ff00n, null]);
  assert.deepEqual(radialTwoLong.colors, [0xffff0000, 0xff00ff00]);

  // VectorDrawable：像素比、native tree、抗锯齿与 create
  const VD = 'Landroid/graphics/drawable/VectorDrawable;';
  const vectorDrawable = { baseWidth: 24, baseHeight: 24, viewportWidth: 48, viewportHeight: 24 };
  assert.equal(call(VD, 'getPixelSize()F', vectorDrawable), 1);
  vectorDrawable.viewportHeight = 48;
  assert.equal(call(VD, 'getPixelSize()F', vectorDrawable), 2);
  assert.equal(call(VD, 'getPixelSize()F', {}), 1);
  const nativeTree = call(VD, 'getNativeTree()J', vectorDrawable, [], vm);
  assert.ok(nativeTree > 0n);
  assert.equal(call(VD, 'getNativeTree()J', vectorDrawable, [], vm), nativeTree);
  call(VD, 'setAntiAlias(Z)V', vectorDrawable, [true]);
  assert.equal(vectorDrawable.antiAlias, true);
  const vectorResources = { getDrawable: () => ({ type: 'color', color: 0xff00ff00 }) };
  const createdVector = stat(VD, 'create(Landroid/content/res/Resources;I)Landroid/graphics/drawable/VectorDrawable;',
    [vectorResources, 1], vm);
  assert.ok(createdVector);
  assert.equal(stat(VD, 'create(Landroid/content/res/Resources;I)Landroid/graphics/drawable/VectorDrawable;',
    [{ getDrawable: () => null }, 1], vm), null);

  // WindowInsets$Builder：圆角、隐私指示器、round 与 alwaysConsumeSystemBars
  const WIB = 'Landroid/view/WindowInsets$Builder;';
  const insetsBuilder = { left: 0, top: 0, right: 0, bottom: 0, roundedCorners: new Map() };
  const roundedCorners = { $peer: { corners: [1, 2, 3, 4] } };
  const privacyBounds = { $peer: { bounds: { left: 10, top: 20, right: 30, bottom: 40 } } };
  assert.equal(call(WIB, 'setRoundedCorners(Landroid/view/RoundedCorners;)Landroid/view/WindowInsets$Builder;',
    insetsBuilder, [roundedCorners]), insetsBuilder);
  assert.equal(call(WIB, 'setPrivacyIndicatorBounds(Landroid/view/PrivacyIndicatorBounds;)Landroid/view/WindowInsets$Builder;',
    insetsBuilder, [privacyBounds]), insetsBuilder);
  assert.equal(call(WIB, 'setRound(Z)Landroid/view/WindowInsets$Builder;', insetsBuilder, [true]), insetsBuilder);
  assert.equal(call(WIB, 'setAlwaysConsumeSystemBars(Z)Landroid/view/WindowInsets$Builder;', insetsBuilder, [true]), insetsBuilder);
  const builtInsets = call(WIB, 'build()Landroid/view/WindowInsets;', insetsBuilder, [], vm);
  assert.equal(builtInsets.$peer.roundedCornersObject, roundedCorners);
  assert.equal(builtInsets.$peer.privacyIndicatorBoundsObject, privacyBounds);
  assert.equal(builtInsets.$peer.round, true);
  assert.equal(builtInsets.$peer.alwaysConsumeSystemBars, true);

  // Shape：resize 钳制、onResize、hasAlpha 与 clone
  const SH = 'Landroid/graphics/drawable/shapes/Shape;';
  const shape = { width: 10, height: 20 };
  call(SH, 'resize(FF)V', shape, [30, 40]);
  assert.equal(shape.width, 30);
  assert.equal(shape.height, 40);
  call(SH, 'resize(FF)V', shape, [-5, -1]);
  assert.equal(shape.width, 0);
  assert.equal(shape.height, 0);
  call(SH, 'onResize(FF)V', shape, [50, 60]);
  assert.equal(shape.width, 50);
  assert.equal(shape.height, 60);
  assert.equal(call(SH, 'hasAlpha()Z', shape), 1);
  const shapeClone = call(SH, 'clone()Landroid/graphics/drawable/shapes/Shape;', shape, [], vm);
  assert.notEqual(shapeClone.$peer, shape);
  assert.equal(shapeClone.$peer.width, 50);
  assert.equal(shapeClone.$peer.height, 60);

  // ConfigurationInfo：复制构造、GLES 版本与 Parcel
  const CI = 'Landroid/content/pm/ConfigurationInfo;';
  const configurationInfo = { reqGlEsVersion: 0x00020000, glEsVersion: 0x00030002, reqTouchScreen: 3 };
  const configurationCopy = {};
  call(CI, '<init>(Landroid/content/pm/ConfigurationInfo;)V', configurationCopy, [configurationInfo]);
  assert.equal(configurationCopy.glEsVersion, 0x00030002);
  assert.equal(configurationCopy.reqTouchScreen, 3);
  assert.equal(call(CI, 'getGlEsVersion()Ljava/lang/String;', configurationInfo), '3.2');
  assert.equal(call(CI, 'describeContents()I', configurationInfo), 0);
  const configurationParcel = { $peer: {} };
  call(CI, 'writeToParcel(Landroid/os/Parcel;I)V', configurationInfo, [configurationParcel, 0]);
  assert.equal(configurationParcel.$peer.written[0].kind, 'ConfigurationInfo');
  assert.equal(configurationParcel.$peer.written[0].glEsVersion, 0x00030002);

  // MemoryInfo：Parcel 往返
  const MI = 'Landroid/app/ActivityManager$MemoryInfo;';
  const memoryInfo = { availMem: 1024, totalMem: 4096, threshold: 512, lowMemory: true };
  assert.equal(call(MI, 'describeContents()I', memoryInfo), 0);
  const memoryParcel = { $peer: {} };
  call(MI, 'writeToParcel(Landroid/os/Parcel;I)V', memoryInfo, [memoryParcel, 0]);
  const restoredMemory = {};
  call(MI, 'readFromParcel(Landroid/os/Parcel;)V', restoredMemory, [memoryParcel]);
  assert.equal(restoredMemory.availMem, 1024n);
  assert.equal(restoredMemory.totalMem, 4096n);
  assert.equal(restoredMemory.threshold, 512n);
  assert.equal(restoredMemory.lowMemory, true);

  // AnimatorSet：帧推进、commit 与 shouldPlayTogether
  const ASD = 'Landroid/animation/AnimatorSet;';
  const animatorDef = new NativeClassDef('Ltest/Anim;', {
    methods: {
      'getTotalDuration()J': () => 100n,
      'setCurrentPlayTime(J)V': (self, [time]) => { self.playTime = time; },
    },
  });
  vm.registry.registerNative(animatorDef);
  const animatorA = vm.allocateRawObject('Ltest/Anim;');
  const animatorB = vm.allocateRawObject('Ltest/Anim;');
  const animatorSet = {
    children: [animatorA, animatorB],
    nodes: [
      { animator: animatorA, after: [], before: [], with: [], delay: 0 },
      { animator: animatorB, after: [], before: [], with: [], delay: 0 },
    ],
    mode: 'together',
  };
  assert.equal(call(ASD, 'shouldPlayTogether()Z', animatorSet), 1);
  assert.equal(call(ASD, 'doAnimationFrame(J)Z', animatorSet, [50n], vm), 1);
  assert.equal(animatorA.playTime, 50n);
  assert.equal(call(ASD, 'doAnimationFrame(J)Z', animatorSet, [150n], vm), 0);
  call(ASD, 'commitAnimationFrame(J)V', animatorSet, [150n]);
  assert.equal(animatorSet.committedFrameTime, 150);
  const sequentialSet = {
    children: [animatorA, animatorB],
    nodes: [
      { animator: animatorA, after: [], before: [], with: [], delay: 0 },
      { animator: animatorB, after: [1], before: [], with: [], delay: 0 },
    ],
  };
  assert.equal(call(ASD, 'shouldPlayTogether()Z', sequentialSet), 0);

  // AccelerateInterpolator：factor 构造、属性解析与 native 句柄
  const AI = 'Landroid/view/animation/AccelerateInterpolator;';
  const accelerateDefault = { factor: 1 };
  assert.equal(call(AI, 'getInterpolation(F)F', accelerateDefault, [0.5]), 0.25);
  const accelerateFactor = {};
  call(AI, '<init>(F)V', accelerateFactor, [2]);
  assert.ok(Math.abs(call(AI, 'getInterpolation(F)F', accelerateFactor, [0.5]) - 0.0625) < 1e-6);
  const accelerateAttrs = {};
  const accelerateAttrSet = { $attrNode: { attrs: [{ name: 'android:factor', value: '1.5', dataType: 0x04 }] } };
  call(AI, '<init>(Landroid/content/Context;Landroid/util/AttributeSet;)V', accelerateAttrs, [null, accelerateAttrSet]);
  assert.ok(Math.abs(call(AI, 'getInterpolation(F)F', accelerateAttrs, [0.5]) - 0.125) < 1e-6);
  const nativeInterpolator = call(AI, 'createNativeInterpolator()J', accelerateFactor, [], vm);
  assert.ok(nativeInterpolator > 0n);
  assert.equal(call(AI, 'createNativeInterpolator()J', accelerateFactor, [], vm), nativeInterpolator);

  // Overshoot/Anticipate/Cycle：tension/cycles 构造与属性读取
  const OI = 'Landroid/view/animation/OvershootInterpolator;';
  const overshoot = { tension: 2 };
  assert.ok(Math.abs(call(OI, 'getInterpolation(F)F', overshoot, [0.5]) - 1.125) < 1e-6);
  const overshootTension = {};
  call(OI, '<init>(F)V', overshootTension, [3]);
  assert.ok(Math.abs(call(OI, 'getInterpolation(F)F', overshootTension, [0.5]) - 1.25) < 1e-6);
  const overshootAttr = {};
  call(OI, '<init>(Landroid/content/res/Resources;Landroid/content/res/Resources$Theme;Landroid/util/AttributeSet;)V',
    overshootAttr, [null, null, { $attrNode: { attrs: [{ name: 'android:tension', value: '1.5' }] } }]);
  assert.ok(Math.abs(call(OI, 'getInterpolation(F)F', overshootAttr, [0.5]) - 1.0625) < 1e-6);
  const ANI = 'Landroid/view/animation/AnticipateInterpolator;';
  const anticipate = { tension: 2 };
  assert.ok(Math.abs(call(ANI, 'getInterpolation(F)F', anticipate, [0.5]) + 0.125) < 1e-6);
  const anticipateTension = {};
  call(ANI, '<init>(F)V', anticipateTension, [4]);
  assert.ok(Math.abs(call(ANI, 'getInterpolation(F)F', anticipateTension, [0.5]) + 0.375) < 1e-6);
  const CY = 'Landroid/view/animation/CycleInterpolator;';
  const cycle = { cycles: 2 };
  assert.ok(Math.abs(call(CY, 'getInterpolation(F)F', cycle, [0.25])) < 1e-6);
  const cycleAttr = {};
  call(CY, '<init>(Landroid/content/Context;Landroid/util/AttributeSet;)V',
    cycleAttr, [null, { $attrNode: { attrs: [{ name: 'android:cycles', value: '1.5' }] } }]);
  assert.equal(cycleAttr.cycles, 1.5);
  const cycleNative = call(CY, 'createNativeInterpolator()J', cycle, [], vm);
  assert.ok(cycleNative > 0n);
  assert.equal(call(CY, 'createNativeInterpolator()J', cycle, [], vm), cycleNative);

  // Message：setCallback/setWhat 链式与 recycle 限制
  const MSG = 'Landroid/os/Message;';
  const message = { what: 0, callback: null };
  const messageCallback = { $peer: {} };
  assert.equal(call(MSG, 'setCallback(Ljava/lang/Runnable;)Landroid/os/Message;', message, [messageCallback]), message);
  assert.equal(call(MSG, 'getCallback()Ljava/lang/Runnable;', message), messageCallback);
  assert.equal(call(MSG, 'setWhat(I)Landroid/os/Message;', message, [42]), message);
  assert.equal(message.what, 42);
  stat(MSG, 'updateCheckRecycle(I)V', [31]);
  assert.equal(vm.messageRecycleLimit, 31);

  // Toast：Looper 构造、WindowParams 与带 Looper 的 makeText
  const TS = 'Landroid/widget/Toast;';
  const toastPeer = {};
  call(TS, '<init>(Landroid/content/Context;Landroid/os/Looper;)V', toastPeer, [null, 'looper']);
  assert.equal(toastPeer.looper, 'looper');
  toastPeer.gravity = 81;
  toastPeer.xOffset = 12;
  toastPeer.yOffset = 24;
  const windowParams = call(TS, 'getWindowParams()Landroid/view/WindowManager$LayoutParams;', toastPeer, [], vm);
  assert.equal(windowParams.$peer.gravity, 81);
  assert.equal(windowParams.$peer.x, 12);
  assert.equal(windowParams.$peer.y, 24);
  assert.equal(call(TS, 'getWindowParams()Landroid/view/WindowManager$LayoutParams;', toastPeer, [], vm), windowParams);
  const looperToast = stat(TS, 'makeText(Landroid/content/Context;Landroid/os/Looper;Ljava/lang/CharSequence;I)Landroid/widget/Toast;',
    [null, 'looper', 'hello toast', 1], vm);
  assert.equal(looperToast.$peer.text, 'hello toast');
  assert.equal(looperToast.$peer.duration, 1);
  assert.equal(looperToast.$peer.looper, 'looper');

  // ColorMatrixColorFilter：数组/ColorMatrix 设置与读取
  const CMC = 'Landroid/graphics/ColorMatrixColorFilter;';
  const colorFilter = { matrix: null };
  const identityBits = vm.newArray('[F', 20, [1, 0, 0, 0, 0, 0, 1, 0, 0, 0, 0, 0, 1, 0, 0, 0, 0, 0, 1, 0]
    .map((value) => numberToFloatBits(value)));
  call(CMC, 'setColorMatrixArray([F)V', colorFilter, [identityBits]);
  const matrixTarget = { $peer: {} };
  call(CMC, 'getColorMatrix(Landroid/graphics/ColorMatrix;)V', colorFilter, [matrixTarget]);
  assert.deepEqual(matrixTarget.$peer.values, [1, 0, 0, 0, 0, 0, 1, 0, 0, 0, 0, 0, 1, 0, 0, 0, 0, 0, 1, 0]);
  const colorMatrix = { $peer: { values: [0.5, 0, 0, 0, 0, 0, 0.5, 0, 0, 0, 0, 0, 0.5, 0, 0, 0, 0, 0, 1, 0] } };
  call(CMC, 'setColorMatrix(Landroid/graphics/ColorMatrix;)V', colorFilter, [colorMatrix]);
  const matrixTarget2 = { $peer: {} };
  call(CMC, 'getColorMatrix(Landroid/graphics/ColorMatrix;)V', colorFilter, [matrixTarget2]);
  assert.equal(matrixTarget2.$peer.values[0], 0.5);
  const emptyFilter = { matrix: null };
  const identityTarget = { $peer: {} };
  call(CMC, 'getColorMatrix(Landroid/graphics/ColorMatrix;)V', emptyFilter, [identityTarget]);
  assert.equal(identityTarget.$peer.values.length, 20);
  assert.equal(identityTarget.$peer.values[0], 1);

  // WebViewClient：提交可见、未处理输入与渲染进程崩溃
  const WVC = 'Landroid/webkit/WebViewClient;';
  const webViewClient = {};
  call(WVC, 'onPageCommitVisible(Landroid/webkit/WebView;Ljava/lang/String;)V', webViewClient,
    [null, 'https://example.com/committed']);
  assert.equal(webViewClient.lastCommittedUrl, 'https://example.com/committed');
  const inputEvent = { $peer: { action: 0 } };
  call(WVC, 'onUnhandledInputEvent(Landroid/webkit/WebView;Landroid/view/InputEvent;)V', webViewClient, [null, inputEvent]);
  assert.equal(webViewClient.lastUnhandledInputEvent, inputEvent);
  const renderGoneDetail = { $peer: { crashed: true } };
  assert.equal(call(WVC, 'onRenderProcessGone(Landroid/webkit/WebView;Landroid/webkit/RenderProcessGoneDetail;)Z',
    webViewClient, [null, renderGoneDetail]), 0);
  assert.equal(webViewClient.lastRenderProcessGoneDetail, renderGoneDetail);

  // AdapterViewFlipper：autoStart 状态同步与宿主推进通知
  const AVF = 'Landroid/widget/AdapterViewFlipper;';
  const flipper = { autoStart: false, flipping: false };
  call(AVF, 'setAutoStart(Z)V', flipper, [true]);
  assert.equal(flipper.autoStart, true);
  assert.equal(flipper.flipping, true);
  assert.equal(call(AVF, 'isAutoStart()Z', flipper), 1);
  call(AVF, 'setAutoStart(Z)V', flipper, [false]);
  assert.equal(flipper.flipping, false);
  call(AVF, 'fyiWillBeAdvancedByHostKThx()V', flipper);
  call(AVF, 'fyiWillBeAdvancedByHostKThx()V', flipper);
  assert.equal(flipper.hostAdvancedCount, 2);

  // StrictMode Violation：cause、stack trace 与 fillInStackTrace
  const VI = 'Landroid/os/strictmode/Violation;';
  const violation = {};
  const violationCause = { $peer: { message: 'cause' } };
  assert.equal(call(VI, 'initCause(Ljava/lang/Throwable;)Ljava/lang/Throwable;', violation, [violationCause]), violation);
  assert.equal(violation.cause, violationCause);
  assert.throws(() => call(VI, 'initCause(Ljava/lang/Throwable;)Ljava/lang/Throwable;', violation, [violationCause]));
  const stackTrace = vm.newArray('[Ljava/lang/StackTraceElement;', 1, [{ $peer: { methodName: 'run' } }]);
  call(VI, 'setStackTrace([Ljava/lang/StackTraceElement;)V', violation, [stackTrace]);
  assert.equal(violation.stackTrace.length, 1);
  assert.equal(call(VI, 'fillInStackTrace()Ljava/lang/Throwable;', violation), violation);

  // Dialog：Message 构造、onWindowDismissed 与 takeCancelAndDismissListeners
  const DLG = 'Landroid/app/Dialog;';
  const cancelMessage = { $peer: { what: 7 } };
  const dialog = { cancelMessage: null, cancelable: true };
  call(DLG, '<init>(Landroid/content/Context;ZLandroid/os/Message;)V', dialog, [null, false, cancelMessage]);
  assert.equal(dialog.cancelable, false);
  assert.equal(dialog.cancelMessage, cancelMessage);
  const cancelListener = { $peer: { name: 'cancel' } };
  const dismissListener = { $peer: { name: 'dismiss' } };
  assert.equal(call(DLG, 'takeCancelAndDismissListeners(Ljava/lang/String;Landroid/content/DialogInterface$OnCancelListener;Landroid/content/DialogInterface$OnDismissListener;)Z',
    dialog, ['who1', cancelListener, dismissListener]), 1);
  assert.equal(dialog.cancelListener, cancelListener);
  assert.equal(dialog.dismissListener, dismissListener);
  assert.equal(dialog.mCancelAndDismissTaken, 'who1');
  const emptyDialog = {};
  assert.equal(call(DLG, 'takeCancelAndDismissListeners(Ljava/lang/String;Landroid/content/DialogInterface$OnCancelListener;Landroid/content/DialogInterface$OnDismissListener;)Z',
    emptyDialog, ['who', null, null]), 0);
  const dismissListenerDef = new NativeClassDef('Ltest/OnDismiss;', {
    methods: { 'onDismiss(Landroid/content/DialogInterface;)V': (self) => { self.dismissed = true; } },
  });
  vm.registry.registerNative(dismissListenerDef);
  const onDismiss = vm.allocateRawObject('Ltest/OnDismiss;');
  const shownDialog = { showing: true, vm, dismissListener: onDismiss, dialogObject: 'dialog-object' };
  call(DLG, 'onWindowDismissed(ZZ)V', shownDialog);
  assert.equal(shownDialog.showing, false);
  assert.equal(onDismiss.dismissed, true);

  // RatingBar：监听器读写与 indicator
  const RB = 'Landroid/widget/RatingBar;';
  const ratingBar = { view: { invalidate: () => {} } };
  const ratingListener = { $peer: {} };
  call(RB, 'setOnRatingBarChangeListener(Landroid/widget/RatingBar$OnRatingBarChangeListener;)V', ratingBar, [ratingListener]);
  assert.equal(call(RB, 'getOnRatingBarChangeListener()Landroid/widget/RatingBar$OnRatingBarChangeListener;', ratingBar), ratingListener);
  assert.equal(call(RB, 'isIndicator()Z', ratingBar), 0);
  call(RB, 'setIsIndicator(Z)V', ratingBar, [true]);
  assert.equal(call(RB, 'isIndicator()Z', ratingBar), 1);

  // Filter：performFiltering/publishResults 与 delayer
  const FT = 'Landroid/widget/Filter;';
  const filter = { items: ['apple', 'banana', 'avocado'] };
  const filterResults = call(FT, 'performFiltering(Ljava/lang/CharSequence;)Landroid/widget/Filter$FilterResults;', filter, ['ap'], vm);
  assert.equal(filterResults.$peer.count, 1);
  assert.deepEqual(filterResults.$peer.values, ['apple']);
  const allResults = call(FT, 'performFiltering(Ljava/lang/CharSequence;)Landroid/widget/Filter$FilterResults;', filter, [null], vm);
  assert.equal(allResults.$peer.count, 3);
  call(FT, 'publishResults(Ljava/lang/CharSequence;Landroid/widget/Filter$FilterResults;)V', filter,
    ['ap', filterResults]);
  assert.equal(filter.lastConstraint, 'ap');
  assert.deepEqual(filter.filteredItems, ['apple']);
  assert.equal(filter.filterVersion, 1);
  const delayer = { $peer: {} };
  call(FT, 'setDelayer(Landroid/widget/Filter$Delayer;)V', filter, [delayer]);
  assert.equal(filter.delayer, delayer);

  // SizeF：字符串解析、Parcelable 描述与写入
  const SIZEF = 'Landroid/util/SizeF;';
  const parsedSizeF = stat(SIZEF, 'parseSizeF(Ljava/lang/String;)Landroid/util/SizeF;', ['1920x1080']);
  const parsedSizeFPeer = vm.registry.getPeer(parsedSizeF, SIZEF);
  assert.equal(parsedSizeFPeer.width, 1920);
  assert.equal(parsedSizeFPeer.height, 1080);
  const starredSizeF = stat(SIZEF, 'parseSizeF(Ljava/lang/String;)Landroid/util/SizeF;', ['640*480']);
  const starredSizeFPeer = vm.registry.getPeer(starredSizeF, SIZEF);
  assert.equal(starredSizeFPeer.width, 640);
  assert.equal(starredSizeFPeer.height, 480);
  assert.throws(() => stat(SIZEF, 'parseSizeF(Ljava/lang/String;)Landroid/util/SizeF;', ['no-separator']));
  assert.throws(() => stat(SIZEF, 'parseSizeF(Ljava/lang/String;)Landroid/util/SizeF;', ['12xabc']));
  assert.equal(call(SIZEF, 'describeContents()I', parsedSizeFPeer), 0);
  const sizeParcel = { $peer: {} };
  call(SIZEF, 'writeToParcel(Landroid/os/Parcel;I)V', parsedSizeFPeer, [sizeParcel, 0]);
  assert.equal(sizeParcel.$peer.written.length, 1);
  assert.equal(sizeParcel.$peer.written[0].kind, 'SizeF');
  assert.equal(sizeParcel.$peer.written[0].width, 1920);
  assert.equal(sizeParcel.$peer.written[0].height, 1080);

  // BatteryManager：隐藏构造、有线充电判定与充电状态刷新延迟
  const BATTERY = 'Landroid/os/BatteryManager;';
  const batteryManager = {};
  const batteryStats = { $peer: {} };
  const batteryProperties = { $peer: {} };
  call(BATTERY, '<init>(Landroid/content/Context;Lcom/android/internal/app/IBatteryStats;Landroid/os/IBatteryPropertiesRegistrar;)V',
    batteryManager, [null, batteryStats, batteryProperties]);
  assert.equal(batteryManager.batteryStats, batteryStats);
  assert.equal(batteryManager.batteryProperties, batteryProperties);
  assert.equal(batteryManager.chargingStateUpdateDelayMillis, -1);
  assert.equal(stat(BATTERY, 'isPlugWired(I)Z', [1]), true);
  assert.equal(stat(BATTERY, 'isPlugWired(I)Z', [2]), true);
  assert.equal(stat(BATTERY, 'isPlugWired(I)Z', [4]), false);
  assert.equal(batteryManager.charging, undefined);
  assert.equal(call(BATTERY, 'isCharging()Z', batteryManager), true);
  batteryManager.charging = false;
  assert.equal(call(BATTERY, 'isCharging()Z', batteryManager), false);
  batteryManager.charging = true;
  assert.equal(call(BATTERY, 'isCharging()Z', batteryManager), true);
  assert.equal(call(BATTERY, 'setChargingStateUpdateDelayMillis(I)Z', batteryManager, [5000]), true);
  assert.equal(batteryManager.chargingStateUpdateDelayMillis, 5000);
  assert.equal(call(BATTERY, 'setChargingStateUpdateDelayMillis(I)Z', batteryManager, [-1]), false);
  assert.equal(batteryManager.chargingStateUpdateDelayMillis, 5000);

  // AsyncTask：默认 Executor、Handler/Looper 构造与执行记录
  const AT = 'Landroid/os/AsyncTask;';
  const defaultExecutor = { $peer: {} };
  stat(AT, 'setDefaultExecutor(Ljava/util/concurrent/Executor;)V', [defaultExecutor]);
  assert.equal(vm.asyncTaskDefaultExecutor, defaultExecutor);
  const handlerTask = {};
  const taskHandler = { $peer: {} };
  call(AT, '<init>(Landroid/os/Handler;)V', handlerTask, [taskHandler]);
  assert.equal(handlerTask.$asyncHandler, taskHandler);
  assert.equal(handlerTask.$asyncStatus, 'PENDING');
  const looperTask = {};
  call(AT, '<init>(Landroid/os/Looper;)V', looperTask, ['looper']);
  assert.equal(looperTask.$asyncLooper, 'looper');
  assert.equal(looperTask.$asyncStatus, 'PENDING');
  const executedTask = vm.allocateRawObject(AT);
  call(AT, '<init>()V', executedTask, []);
  assert.equal(call(AT, 'execute([Ljava/lang/Object;)Landroid/os/AsyncTask;', executedTask,
    [vm.newArray('[Ljava/lang/Object;', 0, [])]), executedTask);
  assert.equal(executedTask.$asyncExecutor, defaultExecutor);
  assert.equal(executedTask.$asyncStatus, 'FINISHED');

  // GLES20：ActiveAttrib/ActiveUniform/ShaderSource 的 Buffer 与 byte[] 输出清零
  const GLES20 = 'Landroid/opengl/GLES20;';
  const lengthBuffer = { $peer: { data: [9] } };
  const sizeBuffer = { $peer: { data: [9] } };
  const typeBuffer = { $peer: { data: [9] } };
  const attributeName = vm.newArray('[B', 4, [1, 2, 3, 4]);
  stat(GLES20, 'glGetActiveAttrib(IIILjava/nio/IntBuffer;Ljava/nio/IntBuffer;Ljava/nio/IntBuffer;B)V',
    [1, 0, 4, lengthBuffer, sizeBuffer, typeBuffer, attributeName]);
  assert.deepEqual(lengthBuffer.$peer.data, [0]);
  assert.deepEqual(sizeBuffer.$peer.data, [0]);
  assert.deepEqual(typeBuffer.$peer.data, [0]);
  assert.deepEqual(Array.from(attributeName.$data), [0, 0, 0, 0]);
  const uniformLength = { $peer: { data: [5] } };
  const uniformSize = { $peer: { data: [5] } };
  const uniformType = { $peer: { data: [5] } };
  const uniformName = vm.newArray('[B', 2, [7, 8]);
  stat(GLES20, 'glGetActiveUniform(IIILjava/nio/IntBuffer;Ljava/nio/IntBuffer;Ljava/nio/IntBuffer;B)V',
    [1, 0, 2, uniformLength, uniformSize, uniformType, uniformName]);
  assert.deepEqual(uniformLength.$peer.data, [0]);
  assert.deepEqual(Array.from(uniformName.$data), [0, 0]);
  const sourceLength = { $peer: { data: [3] } };
  const sourceBytes = vm.newArray('[B', 3, [4, 5, 6]);
  stat(GLES20, 'glGetShaderSource(IILjava/nio/IntBuffer;B)V', [1, 3, sourceLength, sourceBytes]);
  assert.deepEqual(sourceLength.$peer.data, [1]);
  assert.deepEqual(Array.from(sourceBytes.$data), [0, 0, 0]);

  // GLSurfaceView$Renderer：默认渲染器记录 surface/draw 回调
  const RENDERER = 'Landroid/opengl/GLSurfaceView$Renderer;';
  const renderer = {};
  const gl10 = { $peer: { kind: 'gl' } };
  const eglConfig = { $peer: { kind: 'config' } };
  call(RENDERER, 'onSurfaceCreated(Ljavax/microedition/khronos/opengles/GL10;Ljavax/microedition/khronos/egl/EGLConfig;)V',
    renderer, [gl10, eglConfig]);
  assert.equal(renderer.gl, gl10);
  assert.equal(renderer.eglConfig, eglConfig);
  assert.equal(renderer.surfaceCreatedCount, 1);
  call(RENDERER, 'onSurfaceChanged(Ljavax/microedition/khronos/opengles/GL10;II)V', renderer, [gl10, 320, 240]);
  assert.equal(renderer.surfaceWidth, 320);
  assert.equal(renderer.surfaceHeight, 240);
  assert.equal(renderer.surfaceChangedCount, 1);
  call(RENDERER, 'onDrawFrame(Ljavax/microedition/khronos/opengles/GL10;)V', renderer, [gl10]);
  assert.equal(renderer.drawFrameCount, 1);

  // URLUtil：百分号解码与资源/无 Cookie 代理 URL 判定
  const URLU = 'Landroid/webkit/URLUtil;';
  const encodedUrl = vm.newArray('[B', 5, [0x61, 0x25, 0x32, 0x30, 0x62]);
  const decodedUrl = stat(URLU, 'decode([B)[B', [encodedUrl]);
  assert.deepEqual(Array.from(decodedUrl.$data), [0x61, 0x20, 0x62]);
  const emptyDecoded = stat(URLU, 'decode([B)[B', [vm.newArray('[B', 0, [])]);
  assert.equal(emptyDecoded.$data.length, 0);
  assert.throws(() => stat(URLU, 'decode([B)[B', [vm.newArray('[B', 2, [0x61, 0x25])]));
  assert.throws(() => stat(URLU, 'decode([B)[B', [vm.newArray('[B', 3, [0x25, 0x7a, 0x7a])]));
  assert.equal(stat(URLU, 'isResourceUrl(Ljava/lang/String;)Z', ['file:///android_res/drawable/icon.png']), true);
  assert.equal(stat(URLU, 'isResourceUrl(Ljava/lang/String;)Z', ['file:///android_asset/index.html']), false);
  assert.equal(stat(URLU, 'isResourceUrl(Ljava/lang/String;)Z', [null]), false);
  assert.equal(stat(URLU, 'isCookielessProxyUrl(Ljava/lang/String;)Z', ['file:///cookieless_proxy/x']), true);
  assert.equal(stat(URLU, 'isCookielessProxyUrl(Ljava/lang/String;)Z', ['https://example.com']), false);

  // JsPromptResult：ResultReceiver 构造、字符串确认与结果读取
  const JPR = 'Landroid/webkit/JsPromptResult;';
  const promptResult = {};
  const promptReceiver = { $peer: {} };
  call(JPR, '<init>(Landroid/webkit/JsResult$ResultReceiver;)V', promptResult, [promptReceiver]);
  assert.equal(promptResult.$receiver, promptReceiver);
  assert.equal(promptResult.$confirmed, false);
  assert.equal(promptResult.$done, false);
  call(JPR, 'confirm(Ljava/lang/String;)V', promptResult, ['typed text']);
  assert.equal(promptResult.$text, 'typed text');
  assert.equal(promptResult.$confirmed, true);
  assert.equal(promptResult.$done, true);
  assert.equal(call(JPR, 'getStringResult()Ljava/lang/String;', promptResult), 'typed text');

  // RectF：short string、PrintWriter 输出与缩放
  const RF = 'Landroid/graphics/RectF;';
  const rectF = {
    left: numberToFloatBits(1),
    top: numberToFloatBits(2),
    right: numberToFloatBits(3),
    bottom: numberToFloatBits(4),
  };
  const rectStringBuilder = { $peer: { parts: ['old'] } };
  assert.equal(call(RF, 'toShortString(Ljava/lang/StringBuilder;)Ljava/lang/String;', rectF, [rectStringBuilder]),
    '[1,2][3,4]');
  assert.deepEqual(rectStringBuilder.$peer.parts, ['[1,2][3,4]']);
  const rectPrintWriter = vm.allocateRawObject('Ljava/io/PrintWriter;');
  rectPrintWriter.$peer = { writer: { buffer: '' } };
  call(RF, 'printShortString(Ljava/io/PrintWriter;)V', rectF, [rectPrintWriter], vm);
  assert.equal(rectPrintWriter.$peer.writer.buffer, '[1,2][3,4]');
  call(RF, 'scale(F)V', rectF, [2]);
  assert.equal(call(RF, 'width()F', rectF), 4);
  assert.equal(call(RF, 'height()F', rectF), 4);

  // MediaCodecList：模式构造、getCodecInfos 与静态 getInfoFor
  const MCL = 'Landroid/media/MediaCodecList;';
  const codecList = {};
  call(MCL, '<init>(I)V', codecList, [0]);
  assert.equal(codecList.mode, 0);
  assert.equal(codecList.codecInfos.length, 4);
  const codecInfos = call(MCL, 'getCodecInfos()[Landroid/media/MediaCodecInfo;', codecList, [], vm);
  assert.equal(codecInfos.$data.length, 4);
  assert.equal(codecInfos.$data[0].className, 'OMX.google.aac.decoder');
  const h264Info = stat(MCL, 'getInfoFor(Ljava/lang/String;)Landroid/media/MediaCodecInfo;', ['OMX.google.h264.encoder']);
  assert.equal(h264Info.className, 'OMX.google.h264.encoder');
  assert.equal(call('Landroid/media/MediaCodecInfo;', 'isEncoder()Z', h264Info), true);
  assert.throws(() => stat(MCL, 'getInfoFor(Ljava/lang/String;)Landroid/media/MediaCodecInfo;', ['missing.codec']));

  // SparseArray：removeReturnOld 与按值查找（键按升序）
  const SA = 'Landroid/util/SparseArray;';
  const sparseArray = { entries: new Map([[1, 'a'], [2, 'b'], [3, 'b']]) };
  assert.equal(call(SA, 'removeReturnOld(I)Ljava/lang/Object;', sparseArray, [1]), 'a');
  assert.equal(sparseArray.entries.has(1), false);
  assert.equal(call(SA, 'removeReturnOld(I)Ljava/lang/Object;', sparseArray, [9]), null);
  assert.equal(call(SA, 'indexOfValueByValue(Ljava/lang/Object;)I', sparseArray, ['b']), 0);
  assert.equal(call(SA, 'indexOfValueByValue(Ljava/lang/Object;)I', sparseArray, ['z']), -1);

  // Keyframe：ofInt(FI) 静态构造与 value type
  const KEYF = 'Landroid/animation/Keyframe;';
  const intFrame = stat(KEYF, 'ofInt(FI)Landroid/animation/Keyframe;', [0.5, 7], vm);
  assert.equal(intFrame.$peer.fraction, 0.5);
  assert.equal(intFrame.$peer.value, 7);
  assert.equal(intFrame.$peer.hasValue, true);
  assert.equal(intFrame.$peer.valueType, 'int');
  const frameType = call(KEYF, 'getType()Ljava/lang/Class;', intFrame.$peer, [], vm);
  assert.equal(frameType.$peer?.descriptor ?? frameType.$descriptor, 'I');

  // TypeConverter：构造保存源/目标类型，convert 默认恒等
  const TCONV = 'Landroid/animation/TypeConverter;';
  const converter = {};
  const fromClass = { $peer: { descriptor: 'Ljava/lang/Object;' } };
  const toClass = { $peer: { descriptor: 'Ljava/lang/Integer;' } };
  call(TCONV, '<init>(Ljava/lang/Class;Ljava/lang/Class;)V', converter, [fromClass, toClass]);
  assert.equal(converter.fromClass, fromClass);
  assert.equal(converter.toClass, toClass);
  assert.equal(converter.sourceType, 'Ljava/lang/Object;');
  assert.equal(converter.targetType, 'Ljava/lang/Integer;');
  assert.equal(call(TCONV, 'convert(Ljava/lang/Object;)Ljava/lang/Object;', converter, ['value']), 'value');

  // AnimatorPauseListener：暂停/恢复记录调用参数
  const APL = 'Landroid/animation/Animator$AnimatorPauseListener;';
  const pauseListener = {};
  const animatorRef = { $peer: {} };
  call(APL, 'onAnimationPause(Landroid/animation/Animator;)V', pauseListener, [animatorRef]);
  assert.equal(pauseListener.paused, true);
  assert.equal(pauseListener.pausedAnimator, animatorRef);
  call(APL, 'onAnimationResume(Landroid/animation/Animator;)V', pauseListener, [animatorRef]);
  assert.equal(pauseListener.paused, false);
  assert.equal(pauseListener.resumedAnimator, animatorRef);

  // LayoutInflater：预编译开关、Factory 派发与无工厂返回 null
  const LI = 'Landroid/view/LayoutInflater;';
  const inflaterPeer = { vm, context: null, factory: null };
  call(LI, 'setPrecompiledLayoutsEnabledForTesting(Z)V', inflaterPeer, [true]);
  assert.equal(inflaterPeer.precompiledLayoutsEnabled, true);
  assert.equal(call(LI, 'tryCreateView(Landroid/view/View;Ljava/lang/String;Landroid/content/Context;Landroid/util/AttributeSet;)Landroid/view/View;',
    inflaterPeer, [null, 'TextView', null, null], vm), null);
  const factoryDef = new NativeClassDef('Ltest/InflaterFactory;', {
    interfaces: ['Landroid/view/LayoutInflater$Factory2;'],
    methods: {
      'onCreateView(Landroid/view/View;Ljava/lang/String;Landroid/content/Context;Landroid/util/AttributeSet;)Landroid/view/View;': (factory, [parent, name]) => {
        factory.lastName = name;
        const view = vm.allocateRawObject('Ltest/FactoryView;');
        view.$peer = { factoryName: name };
        return view;
      },
    },
  });
  vm.registry.registerNative(factoryDef);
  const factory = vm.allocateRawObject('Ltest/InflaterFactory;');
  inflaterPeer.factory = factory;
  const factoryCreatedView = call(LI, 'tryCreateView(Landroid/view/View;Ljava/lang/String;Landroid/content/Context;Landroid/util/AttributeSet;)Landroid/view/View;',
    inflaterPeer, [null, 'com.example.Custom', null, null], vm);
  assert.equal(factory.lastName, 'com.example.Custom');
  assert.equal(factoryCreatedView.$peer.factoryName, 'com.example.Custom');

  // MenuItem：action button 与 overflow 判定
  const MENUITEM = 'Landroid/view/MenuItem;';
  const menuItem = { showAsAction: 0, actionView: null };
  assert.equal(call(MENUITEM, 'requiresActionButton()Z', menuItem), false);
  assert.equal(call(MENUITEM, 'requiresOverflow()Z', menuItem), true);
  menuItem.showAsAction = 2;
  assert.equal(call(MENUITEM, 'requiresActionButton()Z', menuItem), true);
  assert.equal(call(MENUITEM, 'requiresOverflow()Z', menuItem), false);
  menuItem.showAsAction = 0;
  menuItem.actionView = { $peer: {} };
  menuItem.actionViewExpanded = true;
  assert.equal(call(MENUITEM, 'requiresOverflow()Z', menuItem), false);

  {
  // AnalogClock：now()/onTimeChanged 生成当前时刻
  const CLOCK = 'Landroid/widget/AnalogClock;';
  const analogClock = {};
  const clockNow = call(CLOCK, 'now()Ljava/time/Instant;', analogClock, [], vm);
  assert.equal(typeof clockNow.$peer.epochMilli, 'bigint');
  assert.ok(clockNow.$peer.epochMilli > 0n);
  call(CLOCK, 'onTimeChanged()V', analogClock, [], vm);
  assert.equal(typeof analogClock.time.$peer.epochMilli, 'bigint');
  assert.ok(analogClock.lastTimeChanged > 0);

  // NumberPicker：两位格式化器与当前选中显示值
  const NP = 'Landroid/widget/NumberPicker;';
  const twoDigitFormatter = stat(NP, 'getTwoDigitFormatter()Landroid/widget/NumberPicker$Formatter;', []);
  assert.equal(stat(NP, 'getTwoDigitFormatter()Landroid/widget/NumberPicker$Formatter;', []), twoDigitFormatter);
  assert.equal(call('Landroid/widget/NumberPicker$Formatter;', 'format(I)Ljava/lang/String;', twoDigitFormatter, [7]), '07');
  assert.equal(call('Landroid/widget/NumberPicker$Formatter;', 'format(I)Ljava/lang/String;', twoDigitFormatter, [100]), '');
  const pickerPeer = { view: { value: 5, minValue: 3, displayedValues: ['a', 'b', 'c', 'd'] } };
  assert.equal(call(NP, 'getDisplayedValueForCurrentSelection()Ljava/lang/CharSequence;', pickerPeer, [], vm), 'c');

  // EditText：全选与扩展选择
  const ET = 'Landroid/widget/EditText;';
  const editView = {
    text: 'abcd',
    selectionStart: 1,
    selectionEnd: 1,
    getText() { return this.text; },
    setText(value) { this.text = String(value ?? ''); },
    invalidate() { this.invalidated = true; },
  };
  const editPeer = { view: editView };
  call(ET, 'selectAll()V', editPeer);
  assert.equal(editView.selectionStart, 0);
  assert.equal(editView.selectionEnd, 4);
  call(ET, 'extendSelection(I)V', editPeer, [2]);
  assert.equal(editView.selectionEnd, 2);

  // getText() 返回绑定在视图上的可变 Editable（真机语义）：写操作要回写视图，
  // 键盘/程序改动视图文本后读操作要能刷新到最新内容。
  const SB = 'Landroid/text/SpannableStringBuilder;';
  const editable = call(ET, 'getText()Landroid/text/Editable;', editPeer, [], vm);
  assert.ok(editable?.$peer, 'EditText.getText() 应返回 Editable 对象而不是字符串');
  assert.equal(peerCall(SB, 'toString()Ljava/lang/String;', editable, []), 'abcd');
  assert.equal(call(ET, 'getText()Landroid/text/Editable;', editPeer, [], vm), editable, 'getText() 应返回同一个 Editable');
  peerCall(SB, 'clear()V', editable, []);
  assert.equal(editView.text, '', 'Editable.clear() 应回写视图文本');
  peerCall(SB, 'append(Ljava/lang/CharSequence;)Landroid/text/SpannableStringBuilder;', editable, ['xy']);
  assert.equal(editView.text, 'xy', 'Editable.append() 应回写视图文本');
  peerCall(SB, 'insert(ILjava/lang/CharSequence;)Landroid/text/SpannableStringBuilder;', editable, [1, 'ZZ']);
  assert.equal(editView.text, 'xZZy');
  peerCall(SB, 'delete(II)Landroid/text/SpannableStringBuilder;', editable, [0, 1]);
  assert.equal(editView.text, 'ZZy');
  // 视图侧（键盘输入）改了文本，Editable 读到的必须是最新内容。
  editView.text = 'typed';
  assert.equal(peerCall(SB, 'length()I', editable, []), 5);
  assert.equal(peerCall(SB, 'toString()Ljava/lang/String;', editable, []), 'typed');

  // LinearLayout：divider 宽度与分隔线插入判定
  const LL = 'Landroid/widget/LinearLayout;';
  const linearView = {
    orientation: 0,
    showDividers: 2,
    dividerDrawable: { $peer: { intrinsicWidth: 6 } },
    children: [{ visibility: 8 }, { visibility: 0 }],
  };
  const linearPeer = { view: linearView };
  assert.equal(call(LL, 'getDividerWidth()I', linearPeer), 6);
  assert.equal(call(LL, 'hasDividerBeforeChildAt(I)Z', linearPeer, [1]), false);
  assert.equal(call(LL, 'hasDividerBeforeChildAt(I)Z', linearPeer, [2]), false);
  linearView.showDividers = 5;
  assert.equal(call(LL, 'hasDividerBeforeChildAt(I)Z', linearPeer, [0]), true);
  assert.equal(call(LL, 'hasDividerBeforeChildAt(I)Z', linearPeer, [2]), true);

  // GridLayout：Printer 读写
  const GL = 'Landroid/widget/GridLayout;';
  const gridPeer = {};
  const gridPrinter = { $peer: {} };
  call(GL, 'setPrinter(Landroid/util/Printer;)V', gridPeer, [gridPrinter]);
  assert.equal(call(GL, 'getPrinter()Landroid/util/Printer;', gridPeer), gridPrinter);

  // AlertDialog/Builder：消息排版与 View 内边距/回收测量
  const AD = 'Landroid/app/AlertDialog;';
  const dialogPeer = { messageView: {} };
  const movementMethod = { $peer: {} };
  call(AD, 'setMessageMovementMethod(Landroid/text/method/MovementMethod;)V', dialogPeer, [movementMethod]);
  assert.equal(dialogPeer.messageMovementMethod, movementMethod);
  call(AD, 'setMessageHyphenationFrequency(I)V', dialogPeer, [3]);
  assert.equal(dialogPeer.messageHyphenationFrequency, 3);
  assert.equal(dialogPeer.messageView.hyphenationFrequency, 3);
  const ADB = 'Landroid/app/AlertDialog$Builder;';
  const builderPeer = {};
  const dialogView = { $peer: {} };
  assert.equal(call(ADB, 'setView(Landroid/view/View;IIII)Landroid/app/AlertDialog$Builder;', builderPeer, [dialogView, 1, 2, 3, 4]),
    builderPeer);
  assert.deepEqual(builderPeer.viewInsets, [1, 2, 3, 4]);
  assert.equal(call(ADB, 'setRecycleOnMeasureEnabled(Z)Landroid/app/AlertDialog$Builder;', builderPeer, [true]), builderPeer);
  assert.equal(builderPeer.recycleOnMeasure, true);

  // Spinner：popup 显示状态与内部 item 点击监听
  const SPINNER = 'Landroid/widget/Spinner;';
  const spinnerPeer = {};
  assert.equal(call(SPINNER, 'isPopupShowing()Z', spinnerPeer), 0);
  spinnerPeer.popupShowing = true;
  assert.equal(call(SPINNER, 'isPopupShowing()Z', spinnerPeer), 1);
  const spinnerItemListener = { $peer: {} };
  call(SPINNER, 'setOnItemClickListenerInt(Landroid/widget/AdapterView$OnItemClickListener;)V', spinnerPeer, [spinnerItemListener]);
  assert.equal(spinnerPeer.itemClickListenerInt, spinnerItemListener);

  // BaseAdapter：autofill options 读写
  const BA = 'Landroid/widget/BaseAdapter;';
  const adapterPeer = {};
  assert.equal(call(BA, 'getAutofillOptions()[Ljava/lang/CharSequence;', adapterPeer, [], vm), null);
  call(BA, 'setAutofillOptions([Ljava/lang/CharSequence;)V', adapterPeer,
    [vm.newArray('[Ljava/lang/CharSequence;', 2, ['hint-a', 'hint-b'])]);
  assert.deepEqual(adapterPeer.autofillOptions, ['hint-a', 'hint-b']);
  const autofill = call(BA, 'getAutofillOptions()[Ljava/lang/CharSequence;', adapterPeer, [], vm);
  assert.deepEqual(Array.from(autofill.$data), ['hint-a', 'hint-b']);

  // AccessibilityAction：Parcelable 写入
  const AA = 'Landroid/view/accessibility/AccessibilityNodeInfo$AccessibilityAction;';
  const actionPeer = { id: 16, label: 'click' };
  assert.equal(call(AA, 'describeContents()I', actionPeer), 0);
  const actionParcel = { $peer: {} };
  call(AA, 'writeToParcel(Landroid/os/Parcel;I)V', actionPeer, [actionParcel, 0]);
  assert.equal(actionParcel.$peer.written[0].kind, 'AccessibilityAction');
  assert.equal(actionParcel.$peer.written[0].id, 16);
  assert.equal(actionParcel.$peer.written[0].label, 'click');

  // DecelerateInterpolator：Resources 构造读取 factor，并申请原生句柄
  const DECEL = 'Landroid/view/animation/DecelerateInterpolator;';
  const decelPeer = {};
  call(DECEL, '<init>(Landroid/content/res/Resources;Landroid/content/res/Resources$Theme;Landroid/util/AttributeSet;)V',
    decelPeer, [null, null, { attrs: [{ name: 'android:factor', value: 3 }] }]);
  assert.equal(decelPeer.factor, 3);
  const decelHandle = call(DECEL, 'createNativeInterpolator()J', decelPeer, [], vm);
  assert.equal(typeof decelHandle, 'bigint');
  assert.equal(call(DECEL, 'createNativeInterpolator()J', decelPeer, [], vm), decelHandle);

  // JSONObject：append 数组累积与 keySet
  const JO = 'Lorg/json/JSONObject;';
  const jsonPeer = { map: Object.create(null) };
  call(JO, 'append(Ljava/lang/String;Ljava/lang/Object;)Lorg/json/JSONObject;', jsonPeer, ['list', 'a'], vm);
  call(JO, 'append(Ljava/lang/String;Ljava/lang/Object;)Lorg/json/JSONObject;', jsonPeer, ['list', 'b'], vm);
  assert.deepEqual(jsonPeer.map.list, ['a', 'b']);
  jsonPeer.map.single = 'x';
  const keySet = call(JO, 'keySet()Ljava/util/Set;', jsonPeer, [], vm);
  assert.deepEqual(keySet.$peer.setItems.sort(), ['list', 'single']);

  // TextPaint：set 复制绘制状态与下划线设置
  const TP = 'Landroid/text/TextPaint;';
  const paintPeer = { paint: { textSize: 12 } };
  const sourcePaintPeer = { paint: { textSize: 20, color: 7 }, underlineColor: 9, underlineThickness: 2 };
  call(TP, 'set(Landroid/text/TextPaint;)V', paintPeer, [sourcePaintPeer]);
  assert.equal(paintPeer.paint.textSize, 20);
  assert.notEqual(paintPeer.paint, sourcePaintPeer.paint);
  assert.equal(paintPeer.underlineColor, 9);
  call(TP, 'setUnderlineText(IF)V', paintPeer, [0xff00ff00, 1.5]);
  assert.equal(paintPeer.underlineColor, 0xff00ff00);
  assert.equal(paintPeer.underlineThickness, 1.5);

  // Shader$TileMode：values/valueOf 枚举缓存
  const TILE = 'Landroid/graphics/Shader$TileMode;';
  const tileValues = stat(TILE, 'values()[Landroid/graphics/Shader$TileMode;', []);
  assert.deepEqual(Array.from(tileValues.$data, (item) => item.$peer.name), ['CLAMP', 'REPEAT', 'MIRROR']);
  assert.equal(stat(TILE, 'valueOf(Ljava/lang/String;)Landroid/graphics/Shader$TileMode;', ['REPEAT']),
    stat(TILE, 'valueOf(Ljava/lang/String;)Landroid/graphics/Shader$TileMode;', ['REPEAT']));
  assert.throws(() => stat(TILE, 'valueOf(Ljava/lang/String;)Landroid/graphics/Shader$TileMode;', ['BOGUS']));

  // 长整型颜色 Shader 与浮点 InsetDrawable 构造
  const LG = 'Landroid/graphics/LinearGradient;';
  const linearGradientPeer = {};
  call(LG, '<init>(FFFF[J[FLandroid/graphics/Shader$TileMode;)V', linearGradientPeer,
    [0, 0, 10, 10, vm.newArray('[J', 2, [0xffff0000n, 0xff00ff00n]), vm.newArray('[F', 2, [numberToFloatBits(0), numberToFloatBits(1)])]);
  assert.deepEqual(linearGradientPeer.colors, [0xffff0000, 0xff00ff00]);
  assert.deepEqual(linearGradientPeer.positions, [0, 1]);
  const linearPeer2 = {};
  call(LG, '<init>(FFFFJJLandroid/graphics/Shader$TileMode;)V', linearPeer2, [0, 0, 5, 5, 0xff0000ffn, 0xffffffffn]);
  assert.deepEqual(linearPeer2.colors, [0xff0000ff, 0xffffffff]);
  const SG = 'Landroid/graphics/SweepGradient;';
  const sweepPeer = {};
  call(SG, '<init>(FF[J[F)V', sweepPeer,
    [0, 0, vm.newArray('[J', 2, [0xff112233n, 0xff445566n]), vm.newArray('[F', 2, [numberToFloatBits(0), numberToFloatBits(1)])]);
  assert.deepEqual(sweepPeer.colors, [0xff112233, 0xff445566]);
  const sweepPeer2 = {};
  call(SG, '<init>(FFJJ)V', sweepPeer2, [0, 0, 0xffaabbccn, 0xffddeeffn]);
  assert.deepEqual(sweepPeer2.colors, [0xffaabbcc, 0xffddeeff]);
  const ID = 'Landroid/graphics/drawable/InsetDrawable;';
  const insetPeer = { vm: { resources: { displayMetrics: { density: 2 } } } };
  call(ID, '<init>(Landroid/graphics/drawable/Drawable;F)V', insetPeer, [null, 4]);
  assert.equal(insetPeer.insetLeft, 8);
  const insetPeer2 = { vm: { resources: { displayMetrics: { density: 2 } } } };
  call(ID, '<init>(Landroid/graphics/drawable/Drawable;FFFF)V', insetPeer2, [null, 1, 2, 3, 4]);
  assert.deepEqual([insetPeer2.insetLeft, insetPeer2.insetTop, insetPeer2.insetRight, insetPeer2.insetBottom], [2, 4, 6, 8]);
  }

  {
  // StateListDrawable：状态数量与 constant state
  const SLD = 'Landroid/graphics/drawable/StateListDrawable;';
  const stateListPeer = { layers: [] };
  call(SLD, 'addState([ILandroid/graphics/drawable/Drawable;)V', stateListPeer,
    [vm.newArray('[I', 1, [0x0101009e]), { $peer: {} }]);
  call(SLD, 'addState([ILandroid/graphics/drawable/Drawable;)V', stateListPeer,
    [vm.newArray('[I', 0, []), { $peer: {} }]);
  assert.equal(call(SLD, 'getStateCount()I', stateListPeer), 2);
  const constantState = { $peer: {} };
  call(SLD, 'setConstantState(Landroid/graphics/drawable/DrawableContainer$DrawableContainerState;)V',
    stateListPeer, [constantState]);
  assert.equal(stateListPeer.constantState, constantState);

  // WebStorage：按 origin 的真实配额/使用量与 ValueCallback 回调
  const WS = 'Landroid/webkit/WebStorage;';
  const storage = stat(WS, 'getInstance()Landroid/webkit/WebStorage;', []);
  call(WS, 'setQuotaForOrigin(Ljava/lang/String;J)V', storage.$peer, ['https://a', 1024n]);
  const storageCallbackDef = new NativeClassDef('Ltest/WebStorageCallback;', {
    methods: {
      'onReceiveValue(Ljava/lang/Object;)V': (callback, [value]) => { callback.received = value; },
    },
  });
  vm.registry.registerNative(storageCallbackDef);
  const quotaCallback = vm.allocateRawObject('Ltest/WebStorageCallback;');
  call(WS, 'getQuotaForOrigin(Ljava/lang/String;Landroid/webkit/ValueCallback;)V', storage.$peer,
    ['https://a', quotaCallback], vm);
  assert.equal(quotaCallback.received.$peer.value, 1024n);
  const usageCallback = vm.allocateRawObject('Ltest/WebStorageCallback;');
  call(WS, 'getUsageForOrigin(Ljava/lang/String;Landroid/webkit/ValueCallback;)V', storage.$peer,
    ['https://a', usageCallback], vm);
  assert.equal(usageCallback.received.$peer.value, 0n);
  assert.equal(call(WS, 'getOriginQuota(Ljava/lang/String;)J', storage.$peer, ['https://a']), 1024n);
  assert.equal(call(WS, 'getOriginUsage(Ljava/lang/String;)J', storage.$peer, ['https://a']), 0n);
  call(WS, 'deleteOrigin(Ljava/lang/String;)V', storage.$peer, ['https://a']);
  assert.equal(call(WS, 'getOriginQuota(Ljava/lang/String;)J', storage.$peer, ['https://a']), 5242880n);

  // WebHistoryItem：id 与 clone
  const WHI = 'Landroid/webkit/WebHistoryItem;';
  const historyItemPeer = { $id: 7, $url: 'https://example.com', $title: 'Example', $time: 123 };
  assert.equal(call(WHI, 'getId()I', historyItemPeer), 7);
  const historyClone = call(WHI, 'clone()Landroid/webkit/WebHistoryItem;', historyItemPeer, [], vm);
  assert.equal(historyClone.$peer.$id, 7);
  assert.equal(historyClone.$peer.$url, 'https://example.com');
  assert.equal(historyClone.$peer.$title, 'Example');

  // JsResult：ResultReceiver 构造与 getResult
  const JSR = 'Landroid/webkit/JsResult;';
  const jsResult = {};
  const jsReceiver = { $peer: {} };
  call(JSR, '<init>(Landroid/webkit/JsResult$ResultReceiver;)V', jsResult, [jsReceiver]);
  assert.equal(jsResult.$receiver, jsReceiver);
  assert.equal(call(JSR, 'getResult()Z', jsResult), false);
  call(JSR, 'confirm()V', jsResult);
  assert.equal(call(JSR, 'getResult()Z', jsResult), true);

  // HitTestResult：type/extra 写入
  const HTR = 'Landroid/webkit/WebView$HitTestResult;';
  const hitPeer = {};
  call(HTR, 'setType(I)V', hitPeer, [5]);
  call(HTR, 'setExtra(Ljava/lang/String;)V', hitPeer, ['https://example.com']);
  assert.equal(call(HTR, 'getType()I', hitPeer), 5);
  assert.equal(call(HTR, 'getExtra()Ljava/lang/String;', hitPeer), 'https://example.com');

  // Point：flattenToString 与静态 unflattenFromString
  const PT = 'Landroid/graphics/Point;';
  assert.equal(call(PT, 'flattenToString()Ljava/lang/String;', { x: 3, y: 4 }), '3,4');
  const flatPoint = stat(PT, 'unflattenFromString(Ljava/lang/String;)Landroid/graphics/Point;', ['3,4']);
  const flatPointPeer = vm.registry.getPeer(flatPoint, PT);
  assert.equal(flatPointPeer.x, 3);
  assert.equal(flatPointPeer.y, 4);
  assert.equal(stat(PT, 'unflattenFromString(Ljava/lang/String;)Landroid/graphics/Point;', ['3;4']), null);
  assert.equal(stat(PT, 'unflattenFromString(Ljava/lang/String;)Landroid/graphics/Point;', ['a,b']), null);

  // MeasureSpec：makeSafeMeasureSpec 与 toString
  const MS = 'Landroid/view/View$MeasureSpec;';
  const exactSpec = stat(MS, 'makeSafeMeasureSpec(II)I', [100, 1 << 30]);
  assert.equal(exactSpec, 100 | (1 << 30));
  assert.equal(stat(MS, 'toString(I)Ljava/lang/String;', [exactSpec]), 'MeasureSpec: EXACTLY 100');
  assert.equal(stat(MS, 'toString(I)Ljava/lang/String;', [(200 | (2 << 30))]), 'MeasureSpec: AT_MOST 200');
  assert.equal(stat(MS, 'toString(I)Ljava/lang/String;', [0]), 'MeasureSpec: UNSPECIFIED 0');
  assert.equal(stat(MS, 'makeSafeMeasureSpec(II)I', [50, 0]), 50);

  // TimeInterpolator 默认线性插值
  const TI = 'Landroid/animation/TimeInterpolator;';
  const timeInterpolatorPeer = {};
  assert.equal(call(TI, 'getInterpolation(F)F', timeInterpolatorPeer, [0.5]), 0.5);
  assert.equal(timeInterpolatorPeer.lastInterpolation, 0.5);

  // LinearInterpolator 原生句柄
  const LINIT = 'Landroid/view/animation/LinearInterpolator;';
  const linearInterpolatorPeer = {};
  const linearHandle = call(LINIT, 'createNativeInterpolator()J', linearInterpolatorPeer, [], vm);
  assert.equal(typeof linearHandle, 'bigint');
  assert.equal(call(LINIT, 'createNativeInterpolator()J', linearInterpolatorPeer, [], vm), linearHandle);

  // ColorDrawable Xfermode 与 GradientDrawable antiAlias
  const CD = 'Landroid/graphics/drawable/ColorDrawable;';
  const xfermode = { $peer: {} };
  assert.equal(call(CD, 'getXfermode()Landroid/graphics/Xfermode;', { xfermode }), xfermode);
  assert.equal(call(CD, 'getXfermode()Landroid/graphics/Xfermode;', {}), null);
  const GD = 'Landroid/graphics/drawable/GradientDrawable;';
  const gradientPeer = {};
  call(GD, 'setAntiAlias(Z)V', gradientPeer, [true]);
  assert.equal(gradientPeer.antiAlias, true);
  call(GD, 'setAntiAlias(Z)V', gradientPeer, [false]);
  assert.equal(gradientPeer.antiAlias, false);

  // TypeEvaluator 与 AnimatorUpdateListener 默认实现
  const TE = 'Landroid/animation/TypeEvaluator;';
  assert.equal(call(TE, 'evaluate(FLjava/lang/Object;Ljava/lang/Object;)Ljava/lang/Object;', {}, [0.5, 'start', 'end']), 'end');
  const AUL = 'Landroid/animation/ValueAnimator$AnimatorUpdateListener;';
  const updateListenerPeer = {};
  const updateAnimator = { $peer: {} };
  call(AUL, 'onAnimationUpdate(Landroid/animation/ValueAnimator;)V', updateListenerPeer, [updateAnimator]);
  assert.equal(updateListenerPeer.lastUpdateAnimator, updateAnimator);
  assert.equal(updateListenerPeer.updateCount, 1);

  // FloatEvaluator/IntEvaluator Boxed Number 重载
  const FE = 'Landroid/animation/FloatEvaluator;';
  const floatResult = call(FE, 'evaluate(FLjava/lang/Number;Ljava/lang/Number;)Ljava/lang/Float;',
    {}, [0.5, 2, 10], vm);
  assert.equal(floatResult.$peer.value, 6);
  const IE = 'Landroid/animation/IntEvaluator;';
  const intResult = call(IE, 'evaluate(FLjava/lang/Integer;Ljava/lang/Integer;)Ljava/lang/Integer;',
    {}, [0.5, 2, 5], vm);
  assert.equal(intResult.$peer.value, 4);
  }

  {
  // ArgbEvaluator 单例
  const AE = 'Landroid/animation/ArgbEvaluator;';
  const argbEvaluator = stat(AE, 'getInstance()Landroid/animation/ArgbEvaluator;', []);
  assert.equal(stat(AE, 'getInstance()Landroid/animation/ArgbEvaluator;', []), argbEvaluator);

  // IServiceConnection.connected 按 dead 转发到连接/断开回调
  const ISC = 'Landroid/app/IServiceConnection;';
  const serviceConnectionDef = new NativeClassDef('Ltest/ServiceConnection;', {
    methods: {
      'onServiceConnected(Landroid/content/ComponentName;Landroid/os/IBinder;)V': (self, [name, binder]) => {
        self.connectedName = name;
        self.connectedBinder = binder;
      },
      'onServiceDisconnected(Landroid/content/ComponentName;)V': (self, [name]) => {
        self.disconnectedName = name;
      },
    },
  });
  vm.registry.registerNative(serviceConnectionDef);
  const serviceConnection = vm.allocateRawObject('Ltest/ServiceConnection;');
  const iscPeer = { connection: serviceConnection };
  const componentName = { $peer: {} };
  const binder = { $peer: {} };
  call(ISC, 'connected(Landroid/content/ComponentName;Landroid/os/IBinder;Z)V', iscPeer, [componentName, binder, false], vm);
  assert.equal(serviceConnection.connectedName, componentName);
  assert.equal(serviceConnection.connectedBinder, binder);
  call(ISC, 'connected(Landroid/content/ComponentName;Landroid/os/IBinder;Z)V', iscPeer, [componentName, binder, true], vm);
  assert.equal(serviceConnection.disconnectedName, componentName);

  // Observable.unregisterAll 清空观察者
  const OBS = 'Landroid/database/Observable;';
  const observers = { $peer: { items: [{ $peer: {} }] } };
  const observablePeer = { $fields: new Map([['Landroid/database/Observable;->mObservers:Ljava/util/ArrayList;', observers]]) };
  call(OBS, 'unregisterAll()V', observablePeer);
  assert.equal(observers.$peer.items.length, 0);

  // StructUtsname 五参数构造与 getter
  const UTS = 'Landroid/system/StructUtsname;';
  const utsPeer = {};
  call(UTS, '<init>(Ljava/lang/String;Ljava/lang/String;Ljava/lang/String;Ljava/lang/String;Ljava/lang/String;)V',
    utsPeer, ['Linux', 'device', '5.10.0', '#7 SMP', 'aarch64']);
  assert.equal(call(UTS, 'sysname()Ljava/lang/String;', utsPeer), 'Linux');
  assert.equal(call(UTS, 'nodename()Ljava/lang/String;', utsPeer), 'device');
  assert.equal(call(UTS, 'release()Ljava/lang/String;', utsPeer), '5.10.0');
  assert.equal(call(UTS, 'machine()Ljava/lang/String;', utsPeer), 'aarch64');

  // ColorFilter 原生句柄
  const CF = 'Landroid/graphics/ColorFilter;';
  const colorFilterPeer = {};
  const colorFilterHandle = call(CF, 'getNativeInstance()J', colorFilterPeer, [], vm);
  assert.equal(typeof colorFilterHandle, 'bigint');
  assert.equal(call(CF, 'getNativeInstance()J', colorFilterPeer, [], vm), colorFilterHandle);

  // MenuInflater(Context,Object) 构造
  const MIF = 'Landroid/view/MenuInflater;';
  const menuInflaterPeer = {};
  const menuContext = { $peer: {} };
  call(MIF, '<init>(Landroid/content/Context;Ljava/lang/Object;)V', menuInflaterPeer, [menuContext, 'owner']);
  assert.equal(menuInflaterPeer.context, menuContext);
  assert.equal(menuInflaterPeer.owner, 'owner');

  // LayoutInflater Factory/Factory2 默认抽象回调
  const LF = 'Landroid/view/LayoutInflater$Factory;';
  const factoryPeer = {};
  assert.equal(call(LF, 'onCreateView(Ljava/lang/String;Landroid/content/Context;Landroid/util/AttributeSet;)Landroid/view/View;',
    factoryPeer, ['TextView', null, null]), null);
  assert.equal(factoryPeer.lastCreateViewName, 'TextView');
  const LF2 = 'Landroid/view/LayoutInflater$Factory2;';
  const factory2Peer = {};
  const factoryParent = { $peer: {} };
  assert.equal(call(LF2, 'onCreateView(Landroid/view/View;Ljava/lang/String;Landroid/content/Context;Landroid/util/AttributeSet;)Landroid/view/View;',
    factory2Peer, [factoryParent, 'Button', null, null]), null);
  assert.equal(factory2Peer.lastCreateViewParent, factoryParent);
  assert.equal(factory2Peer.lastCreateViewName, 'Button');

  // Fragment.startActivityForResultAsUser 转发启动
  const FRAG = 'Landroid/app/Fragment;';
  const fragmentPeer = {};
  const originStart = vm.startActivity;
  let startedIntent = null;
  vm.startActivity = (intent) => { startedIntent = intent; };
  const fragmentIntent = { $peer: {} };
  call(FRAG, 'startActivityForResultAsUser(Landroid/content/Intent;ILandroid/os/Bundle;Landroid/os/UserHandle;)V',
    fragmentPeer, [fragmentIntent, 1, null, null], vm);
  vm.startActivity = originStart;
  assert.equal(startedIntent, fragmentIntent);

  // ImageSwitcher.setImageURI 与 ViewFlipper.setAutoStart
  const ISW = 'Landroid/widget/ImageSwitcher;';
  const imageChild = { setImageDrawable(drawable) { this.drawable = drawable; } };
  const imageSwitcherPeer = { view: { children: [imageChild] }, displayedChild: 0 };
  const imageUri = { $peer: { drawable: {} } };
  call(ISW, 'setImageURI(Landroid/net/Uri;)V', imageSwitcherPeer, [imageUri], vm);
  assert.equal(imageSwitcherPeer.imageURI, imageUri);
  assert.ok(imageChild.drawable);
  const VF = 'Landroid/widget/ViewFlipper;';
  const flipperPeer = {};
  assert.equal(call(VF, 'isAutoStart()Z', flipperPeer), 0);
  call(VF, 'setAutoStart(Z)V', flipperPeer, [true]);
  assert.equal(call(VF, 'isAutoStart()Z', flipperPeer), 1);

  // StrictMode 三个监听器
  const SM_LOG = 'Landroid/os/StrictMode$ViolationLogger;';
  const smLoggerPeer = {};
  const violationInfo = { $peer: {} };
  call(SM_LOG, 'log(Landroid/os/StrictMode$ViolationInfo;)V', smLoggerPeer, [violationInfo]);
  assert.equal(smLoggerPeer.lastLoggedViolation, violationInfo);
  const SM_THREAD = 'Landroid/os/StrictMode$OnThreadViolationListener;';
  const smThreadPeer = {};
  const threadViolation = { $peer: {} };
  call(SM_THREAD, 'onThreadViolation(Landroid/os/strictmode/Violation;)V', smThreadPeer, [threadViolation]);
  assert.equal(smThreadPeer.lastThreadViolation, threadViolation);
  const SM_VM = 'Landroid/os/StrictMode$OnVmViolationListener;';
  const smVmPeer = {};
  const vmViolation = { $peer: {} };
  call(SM_VM, 'onVmViolation(Landroid/os/strictmode/Violation;)V', smVmPeer, [vmViolation]);
  assert.equal(smVmPeer.lastVmViolation, vmViolation);

  // MultiAutoCompleteTextView.performFiltering 记录 token 约束
  const MATV = 'Landroid/widget/MultiAutoCompleteTextView;';
  const matvPeer = {};
  call(MATV, 'performFiltering(Ljava/lang/CharSequence;III)V', matvPeer, ['abc,def', 4, 7, 66], vm);
  assert.equal(matvPeer.lastFilterConstraint, 'def');
  assert.equal(matvPeer.lastFilterKeyCode, 66);

  // SearchView/Gallery/ToggleButton/RadioGroup/ProgressBar 状态
  const SV = 'Landroid/widget/SearchView;';
  const searchPeer = {};
  const appSearchData = { $peer: {} };
  call(SV, 'setAppSearchData(Landroid/os/Bundle;)V', searchPeer, [appSearchData]);
  assert.equal(searchPeer.appSearchData, appSearchData);
  const GAL = 'Landroid/widget/Gallery;';
  const galleryPeer = {};
  call(GAL, 'setCallbackOnUnselectedItemClick(Z)V', galleryPeer, [true]);
  assert.equal(galleryPeer.callbackOnUnselectedItemClick, true);
  const TB = 'Landroid/widget/ToggleButton;';
  assert.equal(call(TB, 'getDisabledAlpha()F', {}), 0.5);
  assert.equal(call(TB, 'getDisabledAlpha()F', { disabledAlpha: 0.3 }), 0.3);
  const RG = 'Landroid/widget/RadioGroup;';
  const rgParams = call(RG, 'generateLayoutParams(Landroid/util/AttributeSet;)Landroid/widget/RadioGroup$LayoutParams;',
    {}, [null], vm);
  assert.equal(rgParams.$peer.width, -2);
  assert.equal(rgParams.$peer.weight, 0);
  const PB = 'Landroid/widget/ProgressBar;';
  assert.equal(call(PB, 'getMirrorForRtl()Z', {}), 0);
  assert.equal(call(PB, 'getMirrorForRtl()Z', { mirrorForRtl: true }), 1);

  // OnLongClickListener 与 LayoutParams 复制构造
  const OLC = 'Landroid/view/View$OnLongClickListener;';
  const longClickPeer = {};
  const longClickView = { $peer: {} };
  assert.equal(call(OLC, 'onLongClick(Landroid/view/View;)Z', longClickPeer, [longClickView]), false);
  assert.equal(longClickPeer.lastLongClickView, longClickView);
  const LLP = 'Landroid/widget/LinearLayout$LayoutParams;';
  const llpSelf = { object: { $layoutParams: {} } };
  const llpSource = { object: { $layoutParams: { width: 100, height: 50, weight: 2, gravity: 1, leftMargin: 3 } } };
  call(LLP, '<init>(Landroid/widget/LinearLayout$LayoutParams;)V', llpSelf, [llpSource]);
  assert.equal(llpSelf.object.$layoutParams.width, 100);
  assert.equal(llpSelf.object.$layoutParams.weight, 2);
  assert.equal(llpSelf.object.$layoutParams.gravity, 1);
  const FLP = 'Landroid/widget/FrameLayout$LayoutParams;';
  const flpSelf = { object: { $layoutParams: {} } };
  const flpSource = { object: { $layoutParams: { width: 80, height: 40, gravity: 5 } } };
  call(FLP, '<init>(Landroid/widget/FrameLayout$LayoutParams;)V', flpSelf, [flpSource]);
  assert.equal(flpSelf.object.$layoutParams.width, 80);
  assert.equal(flpSelf.object.$layoutParams.gravity, 5);

  // SparseBooleanArray.setKeyAt、Camera$Size 构造、Size.parseSize
  const SBA = 'Landroid/util/SparseBooleanArray;';
  const sbaPeer = { map: new Map([[1, true], [2, false]]) };
  call(SBA, 'setKeyAt(II)V', sbaPeer, [0, 5]);
  assert.deepEqual([...sbaPeer.map.keys()], [2, 5]);
  assert.equal(sbaPeer.map.get(5), true);
  const CSIZE = 'Landroid/hardware/Camera$Size;';
  const cameraSizePeer = {};
  call(CSIZE, '<init>(Landroid/hardware/Camera;II)V', cameraSizePeer, [null, 1920, 1080]);
  assert.equal(call(CSIZE, 'getWidth()I', cameraSizePeer), 1920);
  assert.equal(call(CSIZE, 'getHeight()I', cameraSizePeer), 1080);
  const SZ = 'Landroid/util/Size;';
  const parsedSize = stat(SZ, 'parseSize(Ljava/lang/String;)Landroid/util/Size;', ['640x480']);
  const parsedSizePeer = vm.registry.getPeer(parsedSize, SZ);
  assert.equal(parsedSizePeer.width, 640);
  assert.equal(parsedSizePeer.height, 480);
  assert.throws(() => stat(SZ, 'parseSize(Ljava/lang/String;)Landroid/util/Size;', ['640']));

  // Matrix.ni / Path.readOnlyNI 原生句柄
  const MAT = 'Landroid/graphics/Matrix;';
  const matrixPeer = {};
  const matrixHandle = call(MAT, 'ni()J', matrixPeer, [], vm);
  assert.equal(typeof matrixHandle, 'bigint');
  assert.equal(call(MAT, 'ni()J', matrixPeer, [], vm), matrixHandle);
  const PATH = 'Landroid/graphics/Path;';
  const pathPeer = {};
  const pathHandle = call(PATH, 'readOnlyNI()J', pathPeer, [], vm);
  assert.equal(typeof pathHandle, 'bigint');
  assert.equal(call(PATH, 'readOnlyNI()J', pathPeer, [], vm), pathHandle);

  // DisplayMetrics.equalsPhysical
  const DM = 'Landroid/util/DisplayMetrics;';
  const metricsA = { widthPixels: 1080, heightPixels: 2400, densityDpi: 420, xdpi: 400, ydpi: 400 };
  const metricsB = { widthPixels: 1080, heightPixels: 2400, densityDpi: 420, xdpi: 400, ydpi: 400 };
  assert.equal(call(DM, 'equalsPhysical(Landroid/util/DisplayMetrics;)Z', metricsA, [metricsB]), true);
  metricsB.widthPixels = 720;
  assert.equal(call(DM, 'equalsPhysical(Landroid/util/DisplayMetrics;)Z', metricsA, [metricsB]), false);

  // ScaleDrawable 浮点构造
  const SD = 'Landroid/graphics/drawable/ScaleDrawable;';
  const scalePeer = {};
  call(SD, '<init>(Landroid/graphics/drawable/Drawable;IFF)V', scalePeer, [null, 3, 0.5, 0.25]);
  assert.equal(scalePeer.gravity, 3);
  assert.equal(scalePeer.scaleWidth, 0.5);
  assert.equal(scalePeer.scaleHeight, 0.25);

  // PermissionRequest 资源数组、FileChooserParams.parseResult、WebViewTransport 构造
  const PR = 'Landroid/webkit/PermissionRequest;';
  const permissionResources = vm.newArray('[Ljava/lang/String;', 2, ['android.webkit.resource.AUDIO_CAPTURE', 'android.webkit.resource.VIDEO_CAPTURE']);
  assert.equal(call(PR, 'getResources()[Ljava/lang/String;', { $resourceArray: permissionResources }), permissionResources);
  const FCP = 'Landroid/webkit/WebChromeClient$FileChooserParams;';
  const uriOne = { $peer: { path: '/tmp/a.txt' } };
  const chooserIntent = { $peer: { data: uriOne } };
  const parsedUris = stat(FCP, 'parseResult(ILandroid/content/Intent;)[Landroid/net/Uri;', [-1, chooserIntent], vm);
  assert.equal(parsedUris.$data.length, 1);
  assert.equal(parsedUris.$data[0], uriOne);
  assert.equal(stat(FCP, 'parseResult(ILandroid/content/Intent;)[Landroid/net/Uri;', [0, chooserIntent], vm), null);
  const WVT = 'Landroid/webkit/WebView$WebViewTransport;';
  const transportPeer = {};
  const transportView = { $peer: {} };
  call(WVT, '<init>(Landroid/webkit/WebView;)V', transportPeer, [transportView]);
  assert.equal(call(WVT, 'getWebView()Landroid/webkit/WebView;', transportPeer), transportView);

  // OvalShape.clone 复制形状
  const OVAL = 'Landroid/graphics/drawable/shapes/OvalShape;';
  const ovalPeer = { width: 10, height: 20, $fields: new Map([['mWidth:F', 0]]) };
  const ovalClone = call(OVAL, 'clone()Landroid/graphics/drawable/shapes/OvalShape;', ovalPeer, [], vm);
  assert.equal(ovalClone.$peer.width, 10);
  assert.equal(ovalClone.$peer.height, 20);
  assert.equal(ovalClone.$fields.get('mWidth:F'), 0);

  // 第 92 轮：Atomic*FieldUpdater / Number 继承 / Window 回调与 Insets / FileChannel / SQLite 内存模式
  const AIFU = 'Ljava/util/concurrent/atomic/AtomicIntegerFieldUpdater;';
  const counter = vm.allocateRawObject('Ldemo/Counter;');
  counter.$fields.set('Ldemo/Counter;->count:I', 5);
  const intUpdater = stat(AIFU, 'newUpdater(Ljava/lang/Class;Ljava/lang/String;)Ljava/util/concurrent/atomic/AtomicIntegerFieldUpdater;',
    [{ $descriptor: 'Ldemo/Counter;' }, 'count']);
  assert.equal(call(AIFU, 'get(Ljava/lang/Object;)I', intUpdater.$peer, [counter], vm), 5);
  call(AIFU, 'set(Ljava/lang/Object;I)V', intUpdater.$peer, [counter, 9], vm);
  assert.equal(counter.$fields.get('Ldemo/Counter;->count:I'), 9);
  assert.equal(call(AIFU, 'incrementAndGet(Ljava/lang/Object;)I', intUpdater.$peer, [counter], vm), 10);
  assert.equal(call(AIFU, 'compareAndSet(Ljava/lang/Object;II)Z', intUpdater.$peer, [counter, 10, 12], vm), true);
  assert.equal(call(AIFU, 'get(Ljava/lang/Object;)I', intUpdater.$peer, [counter], vm), 12);

  const ARFU = 'Ljava/util/concurrent/atomic/AtomicReferenceFieldUpdater;';
  const holder = vm.allocateRawObject('Ldemo/Holder;');
  holder.$fields.set('Ldemo/Holder;->name:Ljava/lang/String;', 'a');
  const refUpdater = stat(ARFU, 'newUpdater(Ljava/lang/Class;Ljava/lang/Class;Ljava/lang/String;)Ljava/util/concurrent/atomic/AtomicReferenceFieldUpdater;',
    [{ $descriptor: 'Ldemo/Holder;' }, { $descriptor: 'Ljava/lang/String;' }, 'name']);
  assert.equal(call(ARFU, 'get(Ljava/lang/Object;)Ljava/lang/Object;', refUpdater.$peer, [holder], vm), 'a');
  assert.equal(call(ARFU, 'compareAndSet(Ljava/lang/Object;Ljava/lang/Object;Ljava/lang/Object;)Z', refUpdater.$peer, [holder, 'a', 'b'], vm), true);
  assert.equal(holder.$fields.get('Ldemo/Holder;->name:Ljava/lang/String;'), 'b');

  assert.equal(defOf('Ljava/lang/Integer;').superDescriptor, 'Ljava/lang/Number;');
  assert.equal(defOf('Ljava/lang/Float;').superDescriptor, 'Ljava/lang/Number;');
  assert.equal(defOf('Ljava/lang/Long;').superDescriptor, 'Ljava/lang/Number;');
  assert.equal(vm.registry.isAssignable('Ljava/lang/Integer;', 'Ljava/lang/Number;'), true);
  assert.equal(call('Ljava/lang/Number;', 'intValue()I', {}), 0);
  assert.equal(call('Ljava/lang/Float;', 'floatValue()F', { value: 2.5 }), 2.5);
  assert.equal(call('Ljava/lang/Float;', 'intValue()I', { value: 2.5 }), 2);

  // Comparable：Kotlin 常把 Integer/String 当 Comparable 使用，需支持接口转换与泛型 compareTo。
  assert.equal(vm.registry.isAssignable('Ljava/lang/Integer;', 'Ljava/lang/Comparable;'), true);
  assert.equal(vm.registry.isAssignable('Ljava/lang/String;', 'Ljava/lang/Comparable;'), true);
  assert.equal(vm.registry.isAssignable('Ljava/lang/Character;', 'Ljava/lang/Comparable;'), true);
  assert.equal(call('Ljava/lang/Integer;', 'compareTo(Ljava/lang/Object;)I', { value: 3 }, [{ value: 5 }]), -1);
  assert.equal(call('Ljava/lang/String;', 'compareTo(Ljava/lang/Object;)I', 'a', ['b']), -1);
  assert.equal(call('Ljava/math/BigDecimal;', 'compareTo(Ljava/lang/Object;)I', { value: 2 }, [{ value: 1 }]), 1);

  // BigDecimal 常量字段：Kotlin 的 checkNotNullParameter 会直接读取 ONE。
  const bdField = (name) => vm.getStaticField({ classDesc: 'Ljava/math/BigDecimal;', name, type: 'Ljava/math/BigDecimal;' });
  assert.equal(call('Ljava/math/BigDecimal;', 'intValue()I', bdField('ZERO').$peer), 0);
  assert.equal(call('Ljava/math/BigDecimal;', 'intValue()I', bdField('ONE').$peer), 1);
  assert.equal(call('Ljava/math/BigDecimal;', 'intValue()I', bdField('TEN').$peer), 10);

  // DecimalFormat.format(Object) 收到 BigDecimal 时应读取 peer.value，而不是格式化成 NaN。
  const df = new (defOf('Ljava/text/DecimalFormat;').ctor)(vm);
  assert.equal(call('Ljava/text/DecimalFormat;', 'format(Ljava/lang/Object;)Ljava/lang/String;', df,
    [vm.instantiate('Ljava/math/BigDecimal;', ['1000'])]), '1000');

  // BigDecimal 的 scale 表示精确十进制位数，格式化的结果不应带 double 尾数噪声。
  const warm = vm.instantiate('Ljava/math/BigDecimal;', ['273.15']);
  const warmSum = call('Ljava/math/BigDecimal;', 'add(Ljava/math/BigDecimal;)Ljava/math/BigDecimal;', warm, [bdField('ZERO')]);
  call('Ljava/text/DecimalFormat;', 'setMaximumFractionDigits(I)V', df, [15]);
  assert.equal(call('Ljava/text/DecimalFormat;', 'format(Ljava/lang/Object;)Ljava/lang/String;', df, [warmSum]), '273.15');
  // new BigDecimal(double) 也必须保留 scale，否则温度换算会把 273.15 截成 273。
  const dblPeer = {};
  defOf('Ljava/math/BigDecimal;').methods.get('<init>(D)V')(dblPeer, [273.15], vm);
  assert.equal(dblPeer.scale, 2);
  assert.equal(call('Ljava/text/DecimalFormat;', 'format(Ljava/lang/Object;)Ljava/lang/String;', df, [{ $peer: dblPeer }]), '273.15');

  // MathContext 必须真正携带 precision；精确除法沿用操作数 preferred scale。
  const mathContext = vm.getStaticField({ classDesc: 'Ljava/math/MathContext;', name: 'DECIMAL128', type: 'Ljava/math/MathContext;' });
  assert.equal(mathContext.$peer.precision, 34);
  const quotient = call('Ljava/math/BigDecimal;', 'divide(Ljava/math/BigDecimal;Ljava/math/MathContext;)Ljava/math/BigDecimal;',
    { $peer: { value: 273.15, scale: 2 } }, [{ $peer: { value: 1, scale: 0 } }, mathContext]);
  assert.equal(quotient.$peer.scale, 2);
  assert.equal(quotient.$peer.value, 273.15);

  const WIN = 'Landroid/view/Window;';
  const winA = { callback: { name: 'a' } };
  const winB = { callback: { name: 'b' } };
  assert.equal(call(WIN, 'getCallback()Landroid/view/Window$Callback;', winA, [], vm), winA.callback);
  assert.equal(call(WIN, 'getCallback()Landroid/view/Window$Callback;', winB, [], vm), winB.callback);
  const winC = {};
  const controller = call(WIN, 'getInsetsController()Landroid/view/WindowInsetsController;', winC, [], vm);
  assert.ok(controller);
  const WIC = 'Landroid/view/WindowInsetsController;';
  call(WIC, 'setSystemBarsAppearance(II)V', controller.$peer, [8, 8], vm);
  assert.equal(call(WIC, 'getSystemBarsAppearance()I', controller.$peer), 8);

  const FOS = 'Ljava/io/FileOutputStream;';
  const channel = call(FOS, 'getChannel()Ljava/nio/channels/FileChannel;', { path: '/tmp/demo.bin' }, [], vm);
  assert.ok(channel);
  const FC = 'Ljava/nio/channels/FileChannel;';
  const fileLock = call(FC, 'lock()Ljava/nio/channels/FileLock;', channel.$peer, [], vm);
  assert.ok(fileLock);
  assert.equal(call(FC, 'isOpen()Z', channel.$peer), true);
  assert.equal(call('Ljava/nio/channels/FileLock;', 'isValid()Z', fileLock.$peer), true);

  const SQLDB = 'Landroid/database/sqlite/SQLiteDatabase;';
  const dbPeer = { statements: [], tables: {}, tableSql: {}, version: 0 };
  call(SQLDB, 'execSQL(Ljava/lang/String;)V', dbPeer,
    ['CREATE TABLE IF NOT EXISTS `history` (`id` INTEGER PRIMARY KEY AUTOINCREMENT, `formula` TEXT NOT NULL, `result` TEXT NOT NULL, `timestamp` INTEGER NOT NULL)'], vm);
  const cursor = call(SQLDB, 'rawQuery(Ljava/lang/String;[Ljava/lang/String;)Landroid/database/Cursor;', dbPeer, ['SELECT * FROM `history`', null], vm);
  assert.deepEqual(cursor.$peer.columns, ['id', 'formula', 'result', 'timestamp']);
  const pragma = call(SQLDB, 'rawQuery(Ljava/lang/String;[Ljava/lang/String;)Landroid/database/Cursor;', dbPeer, ['PRAGMA table_info(`history`)', null], vm);
  assert.equal(pragma.$peer.rows.length, 4);
  const CUR = 'Landroid/database/Cursor;';
  assert.equal(call(CUR, 'getColumnIndexOrThrow(Ljava/lang/String;)I', pragma.$peer, ['name'], vm), 1);
  assert.equal(call(CUR, 'getColumnIndexOrThrow(Ljava/lang/String;)I', cursor.$peer, ['result'], vm), 2);
  assert.equal(call(CUR, 'getCount()I', pragma.$peer), 4);

  // 第 93 轮：注解/Java 时间/Calendar 的真实语义。
  const DOW = 'Ljava/time/DayOfWeek;';
  const thursday = vm.getStaticField({ classDesc: DOW, name: 'THURSDAY', type: DOW });
  assert.equal(call(DOW, 'getValue()I', thursday.$peer), 4);
  assert.equal(call(DOW, 'plus(J)Ljava/time/DayOfWeek;', thursday.$peer, [4n]).$peer.value, 1);
  assert.equal(stat(DOW, 'of(I)Ljava/time/DayOfWeek;', [7]).$peer.value, 7);

  const WF = 'Ljava/time/temporal/WeekFields;';
  const isoWeeks = vm.getStaticField({ classDesc: WF, name: 'ISO', type: WF });
  assert.equal(isoWeeks.$peer.firstDay.$peer.value, 1);
  assert.equal(call(WF, 'getMinimalDaysInFirstWeek()I', isoWeeks.$peer), 4);
  const usLocale = vm.instantiate('Ljava/util/Locale;', ['en', 'US']);
  const usWeeks = stat(WF, 'of(Ljava/util/Locale;)Ljava/time/temporal/WeekFields;', [usLocale]);
  assert.equal(usWeeks.$peer.firstDay.$peer.value, 7);
  assert.equal(call(WF, 'getFirstDayOfWeek()Ljava/time/DayOfWeek;', usWeeks.$peer).$peer.value, 7);

  const CAL = 'Ljava/util/Calendar;';
  const calendar = stat(CAL, 'getInstance()Ljava/util/Calendar;');
  assert.ok(calendar && calendar.$peer);
  call(CAL, 'set(IIIIII)V', calendar.$peer, [2024, 0, 15, 10, 30, 45]);
  assert.equal(call(CAL, 'get(I)I', calendar.$peer, [1]), 2024);
  assert.equal(call(CAL, 'get(I)I', calendar.$peer, [2]), 0);
  assert.equal(call(CAL, 'get(I)I', calendar.$peer, [5]), 15);
  assert.equal(call(CAL, 'get(I)I', calendar.$peer, [11]), 10);
  assert.equal(call(CAL, 'get(I)I', calendar.$peer, [7]), 2);
  assert.equal(call(CAL, 'getActualMaximum(I)I', calendar.$peer, [5]), 31);
  call(CAL, 'add(II)V', calendar.$peer, [5, 20]);
  assert.equal(call(CAL, 'get(I)I', calendar.$peer, [2]), 1);
  assert.equal(call(CAL, 'get(I)I', calendar.$peer, [5]), 4);
  assert.ok(call(CAL, 'getTimeZone()Ljava/util/TimeZone;', calendar.$peer, [], vm));
  assert.equal(call(CAL, 'getFirstDayOfWeek()I', calendar.$peer), 1);

  // 第 94 轮：TextView 文本色状态 / SQLite 标量查询 / 按类获取 ShortcutManager。
  const CSL = 'Landroid/content/res/ColorStateList;';
  const textColors = call('Landroid/widget/TextView;', 'getTextColors()Landroid/content/res/ColorStateList;', { view: { textColor: 0xff336699 } }, [], vm);
  assert.ok(textColors && textColors.$peer);
  assert.equal(call(CSL, 'getDefaultColor()I', textColors.$peer), 0xff336699 | 0);
  const defaultColors = call('Landroid/widget/TextView;', 'getTextColors()Landroid/content/res/ColorStateList;', { view: {} }, [], vm);
  assert.equal(call(CSL, 'getDefaultColor()I', defaultColors.$peer), 0xff000000 | 0);

  const scalarDb = { statements: [], tables: {}, tableSql: {}, version: 0, changes: 3, totalChanges: 9, lastInsertRowId: 42 };
  const changes = call(SQLDB, 'rawQuery(Ljava/lang/String;[Ljava/lang/String;)Landroid/database/Cursor;', scalarDb, ['SELECT changes()', null], vm);
  assert.deepEqual(changes.$peer.columns, ['changes()']);
  assert.equal(changes.$peer.rows[0][0], 3);
  const rowid = call(SQLDB, 'rawQuery(Ljava/lang/String;[Ljava/lang/String;)Landroid/database/Cursor;', scalarDb, ['SELECT last_insert_rowid()', null], vm);
  assert.equal(rowid.$peer.rows[0][0], 42);
  const totalChanges = call(SQLDB, 'rawQuery(Ljava/lang/String;[Ljava/lang/String;)Landroid/database/Cursor;', scalarDb, ['SELECT total_changes()', null], vm);
  assert.equal(totalChanges.$peer.rows[0][0], 9);

  const shortcutByClass = vm.getSystemServiceByClass({ $descriptor: 'Landroid/content/pm/ShortcutManager;' });
  assert.ok(shortcutByClass);
  assert.equal(shortcutByClass.$nativeClass, 'Landroid/content/pm/ShortcutManager;');

  // 第 95 轮：内存 SQLite 的 INSERT/UPDATE/DELETE 与带参查询。
  const sqlDb2 = { statements: [], tables: {}, tableSql: {}, version: 0, changes: 0, totalChanges: 0, lastInsertRowId: 0 };
  call(SQLDB, 'execSQL(Ljava/lang/String;)V', sqlDb2, ['CREATE TABLE IF NOT EXISTS `notes` (`id` INTEGER PRIMARY KEY AUTOINCREMENT, `title` TEXT NOT NULL, `value` TEXT NOT NULL)'], vm);
  const stmtDef = 'Landroid/database/sqlite/SQLiteStatement;';
  const insertRow = (title, value) => {
    const statement = { db: sqlDb2, sql: 'INSERT OR REPLACE INTO `notes` (`id`,`title`,`value`) VALUES (?,?,?)', bindings: [null, null, title, value] };
    return Number(call(stmtDef, 'executeInsert()J', statement, [], vm));
  };
  assert.equal(insertRow('b', '乙'), 1);
  assert.equal(insertRow('a', '甲'), 2);
  const allNotes = call(SQLDB, 'rawQuery(Ljava/lang/String;[Ljava/lang/String;)Landroid/database/Cursor;', sqlDb2, ['SELECT * FROM `notes` ORDER BY `title` COLLATE UNICODE ASC', null], vm);
  assert.deepEqual(allNotes.$peer.rows.map((row) => row[1]), ['a', 'b']);
  const byId = call(SQLDB, 'rawQuery(Ljava/lang/String;[Ljava/lang/String;)Landroid/database/Cursor;', sqlDb2, ['SELECT * FROM notes WHERE id = ?', { $data: ['2'] }], vm);
  assert.equal(byId.$peer.rows.length, 1);
  assert.equal(byId.$peer.rows[0][2], '甲');
  const updateStatement = { db: sqlDb2, sql: 'UPDATE notes SET value = ? WHERE id = ?', bindings: [null, '更新', '2'] };
  assert.equal(call(stmtDef, 'executeUpdateDelete()I', updateStatement, [], vm), 1);
  const updated = call(SQLDB, 'rawQuery(Ljava/lang/String;[Ljava/lang/String;)Landroid/database/Cursor;', sqlDb2, ['SELECT value FROM notes WHERE id = ?', { $data: ['2'] }], vm);
  assert.equal(updated.$peer.rows[0][0], '更新');
  const deleteStatement = { db: sqlDb2, sql: 'DELETE FROM `notes` WHERE `id` = ?', bindings: [null, 1] };
  assert.equal(call(stmtDef, 'executeUpdateDelete()I', deleteStatement, [], vm), 1);
  const remaining = call(SQLDB, 'rawQuery(Ljava/lang/String;[Ljava/lang/String;)Landroid/database/Cursor;', sqlDb2, ['SELECT COUNT(*) FROM notes', null], vm);
  assert.equal(remaining.$peer.rows[0][0], 1);
  const lastRowId = call(SQLDB, 'rawQuery(Ljava/lang/String;[Ljava/lang/String;)Landroid/database/Cursor;', sqlDb2, ['SELECT last_insert_rowid()', null], vm);
  assert.equal(lastRowId.$peer.rows[0][0], 2);

  // 第 96 轮：execSQL 执行 DML + sqlite_master 投影 + Room 的 identity hash。
  const roomDb = { statements: [], tables: {}, tableSql: {}, version: 0, changes: 0, totalChanges: 0, lastInsertRowId: 0 };
  call(SQLDB, 'execSQL(Ljava/lang/String;)V', roomDb,
    ['CREATE TABLE IF NOT EXISTS room_master_table (id INTEGER PRIMARY KEY,identity_hash TEXT)'], vm);
  call(SQLDB, 'execSQL(Ljava/lang/String;)V', roomDb,
    ["INSERT OR REPLACE INTO room_master_table (id,identity_hash) VALUES(42,'deadbeef')"], vm);
  const roomExists = call(SQLDB, 'rawQuery(Ljava/lang/String;[Ljava/lang/String;)Landroid/database/Cursor;', roomDb,
    ["SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'room_master_table'", null], vm);
  assert.deepEqual(roomExists.$peer.columns, ['1']);
  assert.equal(roomExists.$peer.rows[0][0], 1);
  assert.equal(call(SQLDB, 'rawQuery(Ljava/lang/String;[Ljava/lang/String;)Landroid/database/Cursor;', roomDb,
    ["SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'missing_table'", null], vm).$peer.rows.length, 0);
  const identity = call(SQLDB, 'rawQuery(Ljava/lang/String;[Ljava/lang/String;)Landroid/database/Cursor;', roomDb,
    ['SELECT identity_hash FROM room_master_table WHERE id = 42 LIMIT 1', null], vm);
  assert.equal(identity.$peer.rows[0][0], 'deadbeef');
  const masterSql = call(SQLDB, 'rawQuery(Ljava/lang/String;[Ljava/lang/String;)Landroid/database/Cursor;', roomDb,
    ["SELECT sql FROM sqlite_master WHERE name = 'room_master_table'", null], vm);
  assert.match(String(masterSql.$peer.rows[0][0]), /CREATE TABLE[\s\S]*identity_hash/i);

  // StaticLayout$Builder：按真实字宽折行，供应用文本控件测量。
  const fakePaint = { $peer: { paint: { measureText: (value) => String(value).length * 10, getFontMetrics: () => ({ ascent: -10, descent: 3 }) } } };
  const BUILDER = 'Landroid/text/StaticLayout$Builder;';
  const builder = stat(BUILDER, 'obtain(Ljava/lang/CharSequence;IILandroid/text/TextPaint;I)Landroid/text/StaticLayout$Builder;',
    ['abcdef', 0, 6, fakePaint, 20]);
  assert.equal(call(BUILDER, 'setAlignment(Landroid/text/Layout$Alignment;)Landroid/text/StaticLayout$Builder;', builder.$peer, [null], vm), builder);
  assert.equal(call(BUILDER, 'setMaxLines(I)Landroid/text/StaticLayout$Builder;', builder.$peer, [2], vm), builder);
  const layout = call(BUILDER, 'build()Landroid/text/StaticLayout;', builder.$peer, [], vm);
  assert.equal(layout.$peer.width, 20);
  assert.equal(call('Landroid/text/Layout;', 'getLineCount()I', layout.$peer, [], vm), 2);
  assert.equal(call('Landroid/text/Layout;', 'getWidth()I', layout.$peer, [], vm), 20);
  assert.equal(call('Landroid/text/Layout;', 'getLineStart(I)I', layout.$peer, [1], [], vm), 2);
  assert.equal(call('Landroid/text/Layout;', 'getLineEnd(I)I', layout.$peer, [0], [], vm), 2);
  assert.ok(call('Landroid/text/Layout;', 'getHeight()I', layout.$peer, [], vm) >= 26);
  assert.equal(call('Landroid/text/Layout;', 'getEllipsisCount(I)I', layout.$peer, [1], [], vm), 1);

  // Dialog 的 Window 必须有自己的 Callback 与 DecorView，否则 AppCompat 会误判二次安装。
  const WINDOW = 'Landroid/view/Window;';
  const dialogWindow = { dialog: { contentView: null }, vm };
  assert.equal(call(WINDOW, 'getCallback()Landroid/view/Window$Callback;', dialogWindow, [], vm), null);
  const decorView = call(WINDOW, 'getDecorView()Landroid/view/View;', dialogWindow, [], vm);
  assert.ok(decorView, 'Dialog 窗口在 setContentView 前也应能取到 DecorView');
  assert.equal(decorView.$peer.view.id, 0x01020002);
  dialogWindow.callback = { marker: true };
  assert.equal(call(WINDOW, 'getCallback()Landroid/view/Window$Callback;', dialogWindow, [], vm).marker, true);

  // 单选控件必须保留各自 descriptor，且 RadioGroup 是 ViewGroup。
  assert.equal(new RadioGroup().$descriptor, 'Landroid/widget/RadioGroup;');
  assert.equal(new RadioButton().$descriptor, 'Landroid/widget/RadioButton;');
  assert.ok(new RadioGroup() instanceof LinearLayout);

  // AOSP 中 Bundle extends BaseBundle，APK 会以 BaseBundle 作为声明类读写 extras。
  // 两者必须共享同一份 map，且 getLong(String, long) 缺失时返回 fallback。
  const extrasPeer = { map: new Map() };
  call('Landroid/os/Bundle;', 'putLong(Ljava/lang/String;J)V', extrasPeer, ['note_id', 7n]);
  assert.equal(call('Landroid/os/BaseBundle;', 'getLong(Ljava/lang/String;J)J', extrasPeer, ['note_id', 0n]), 7n);
  assert.equal(call('Landroid/os/BaseBundle;', 'getLong(Ljava/lang/String;J)J', extrasPeer, ['missing', -1n]), -1n);
  assert.equal(call('Landroid/os/Bundle;', 'getLong(Ljava/lang/String;J)J', extrasPeer, ['note_id', 0n]), 7n);
  assert.equal(call('Landroid/os/Bundle;', 'getLong(Ljava/lang/String;)J', extrasPeer, ['note_id']), 7n);

  // StateSet：AppCompat 先 trim 再逐项 aget，必须返回真正的 Java int[]。
  const stateSpec = intArray([0x01010000, 0x01010001]);
  const trimmedSpec = stat('Landroid/util/StateSet;', 'trimStateSet([II)[I', [stateSpec, 1]);
  assert.equal(trimmedSpec.$data.length, 1);
  const addedSpec = stat('Landroid/util/StateSet;', 'addState([II)[I', [trimmedSpec, 2]);
  assert.deepEqual([...addedSpec.$data], [0x01010000, 2]);
  assert.equal(stat('Landroid/util/StateSet;', 'stateSetMatches([I[I)Z', [intArray([0x01010000]), addedSpec]), true);
  assert.equal(stat('Landroid/util/StateSet;', 'stateSetMatches([I[I)Z', [intArray([3]), addedSpec]), false);

  // LockSupport.parkNanos 用虚拟时钟兑现等待语义，防止 Future.get(timeout) 无限自旋。
  const clockBefore = vm.clockOffset || 0;
  stat('Ljava/util/concurrent/locks/LockSupport;', 'parkNanos(J)V', [100_000_000n]);
  assert.equal(vm.clockOffset, clockBefore + 100);

  // ReentrantLock 的加锁/解锁是可重入计数，不是空实现。
  const lockPeer = {};
  call('Ljava/util/concurrent/locks/ReentrantLock;', 'lock()V', lockPeer);
  call('Ljava/util/concurrent/locks/ReentrantLock;', 'lock()V', lockPeer);
  assert.equal(call('Ljava/util/concurrent/locks/ReentrantLock;', 'getHoldCount()I', lockPeer), 2);
  call('Ljava/util/concurrent/locks/ReentrantLock;', 'unlock()V', lockPeer);
  assert.equal(call('Ljava/util/concurrent/locks/ReentrantLock;', 'getHoldCount()I', lockPeer), 1);

  // AOSP 的 ContextThemeWrapper 在 android.view 包下，必须可解析。
  assert.ok(defOf('Landroid/view/ContextThemeWrapper;'));

  // String.format 必须支持 flags/width/precision；Material 计时器依赖 %01d/%02d。
  const FORMAT = 'Ljava/lang/String;';
  const FORMAT_ARGS = '[Ljava/lang/Object;';
  const fmt = (pattern, values) => stat(FORMAT, 'format(Ljava/lang/String;[Ljava/lang/Object;)Ljava/lang/String;',
    [pattern, vm.newArray(FORMAT_ARGS, values.length, values)]);
  assert.equal(fmt('%01d:%02d', [5, 7]), '5:07');
  assert.equal(fmt('%05d', [-42]), '-0042');
  assert.equal(fmt('%.2f', [3.14159]), '3.14');
  assert.equal(fmt('%x', [255]), 'ff');
  assert.equal(fmt('%3d|', [7]), '  7|');
  assert.equal(fmt('%s', [null]), 'null');

  // android.R.color 的框架颜色必须按真实资源值解析，否则动态主题会退化成黑色。
  assert.equal(ANDROID_FRAMEWORK_COLORS.get(0x0106001e), 0xfffcfcff);
  assert.equal(ANDROID_FRAMEWORK_COLORS.get(0x01060028), 0xff191c1e);
  assert.equal(ANDROID_FRAMEWORK_COLORS.get(0x0106000c), 0xff000000);

  // values / values-night 变体必须按 uiMode 选择，不能永远取第一个。
  const variants = [
    { config: { language: '', country: '', density: 0, orientation: 0, sdkVersion: 31, uiMode: 0x11 } },
    { config: { language: '', country: '', density: 0, orientation: 0, sdkVersion: 31, uiMode: 0x21 } },
  ];
  const pick = (night) => ResourceTable.prototype.pickVariant.call({ locale: 'zh-CN', density: 2, night }, variants, 1);
  assert.equal(pick(false).config.uiMode, 0x11);
  assert.equal(pick(true).config.uiMode, 0x21);

  // new String(char[]) / new String(char[], int, int) 必须产出真正可当作字符串使用的值。
  // Gson 的 JsonReader.nextName 走这条路径，否则 Map<String, BoundField> 查找会全部落空。
  const chars = vm.newArray('[C', 2, [0x61, 0x62]);
  const direct = {};
  call('Ljava/lang/String;', '<init>([C)V', direct, [chars]);
  assert.equal(direct.value, 'ab');
  assert.equal(direct.$string, 'ab');
  const sliced = {};
  call('Ljava/lang/String;', '<init>([CII)V', sliced, [vm.newArray('[C', 3, [0x78, 0x79, 0x7a]), 1, 2]);
  assert.equal(sliced.value, 'yz');
  assert.equal(sliced.$string, 'yz');
  const classPeer = vm.getClassObject('Ljava/lang/String;');
  assert.equal(stat('Ljava/lang/String;', 'valueOf(Ljava/lang/Object;)Ljava/lang/String;', [classPeer]),
    'class java.lang.String');

  // Class.forName 对不存在的类必须抛 ClassNotFoundException，否则 androidx.lifecycle 会把
  // <Observer>_LifecycleAdapter 当成空壳类，在 getDeclaredConstructor 处炸成 RuntimeException。
  const FOR_NAME = 'forName(Ljava/lang/String;)Ljava/lang/Class;';
  assert.throws(() => stat('Ljava/lang/Class;', FOR_NAME, ['android.app.Application_LifecycleAdapter']),
    (error) => error?.javaException?.$nativeClass === 'Ljava/lang/ClassNotFoundException;'
      || /ClassNotFoundException/.test(error?.message || ''));
  assert.equal(stat('Ljava/lang/Class;', FOR_NAME, ['android.app.Application']).$name, 'android.app.Application');

  // Object.getClass 必须返回实例的真实运行时类，而不是宿主 peer 注册时的父类。
  const appObject = vm.allocateObject(vm.registry.resolve('Landroid/app/Application;'));
  assert.equal(call('Ljava/lang/Object;', 'getClass()Ljava/lang/Class;', appObject).$name, 'android.app.Application');
  const peerBacked = { $object: appObject };
  assert.equal(call('Ljava/lang/Object;', 'getClass()Ljava/lang/Class;', peerBacked).$name, 'android.app.Application');

  // SQLiteCursor 构造器必须按 SQLiteQuery 真实执行查询，Room 的 DAO 行映射依赖它。
  const cursorDb = { tables: {}, changes: 0, totalChanges: 0, version: 1 };
  cursorDb.tables.timers = {
    columns: [{ name: 'id', type: 'INTEGER', pk: true }, { name: 'state', type: 'TEXT' }],
    rows: [{ id: 1n, state: '{"a":{"type":"Idle"}}' }],
  };
  const cursorPeer = {};
  const query = { $peer: { vm, db: cursorDb, sql: 'select * from timers', bindings: [] } };
  call('Landroid/database/sqlite/SQLiteCursor;',
    '<init>(Landroid/database/sqlite/SQLiteCursorDriver;Ljava/lang/String;Landroid/database/sqlite/SQLiteQuery;)V',
    cursorPeer, [null, 'timers', query]);
  assert.deepEqual(cursorPeer.columns, ['id', 'state']);
  assert.equal(cursorPeer.rows.length, 1);
  assert.equal(cursorPeer.rows[0][1], '{"a":{"type":"Idle"}}');
  }
}

/* 第九十九轮：Timer / SimpleDateFormat / 网络 / 编解码等宿主真实语义 */
{
  const SDF = 'Ljava/text/SimpleDateFormat;';
  const sdfPeer = {};
  call(SDF, '<init>(Ljava/lang/String;Ljava/util/Locale;)V', sdfPeer, ['yyyy-MM-dd HH:mm:ss', null]);
  const date = new Date(2024, 0, 2, 3, 4, 5, 6);
  const pad = (value) => String(value).padStart(2, '0');
  const expected = `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} `
    + `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
  const dateArg = { $peer: { time: date.getTime() } };
  assert.equal(call(SDF, 'format(Ljava/util/Date;)Ljava/lang/String;', sdfPeer, [dateArg]), expected);
  call(SDF, 'applyPattern(Ljava/lang/String;)V', sdfPeer, ['yyyy年M月d日']);
  assert.equal(call(SDF, 'toPattern()Ljava/lang/String;', sdfPeer), 'yyyy年M月d日');
  assert.equal(call(SDF, 'format(Ljava/util/Date;)Ljava/lang/String;', sdfPeer, [dateArg]),
    `${date.getFullYear()}年${date.getMonth() + 1}月${date.getDate()}日`);
  const enPeer = {};
  call(SDF, '<init>(Ljava/lang/String;Ljava/util/Locale;)V', enPeer,
    ['MMMM d, yyyy', { $peer: { language: 'en', country: 'US', text: 'en_US' } }]);
  assert.equal(call(SDF, 'format(Ljava/util/Date;)Ljava/lang/String;', enPeer, [dateArg]), 'January 2, 2024');

  // Timer：单次、周期、cancel 与 purge 都作用在真实调度表上。
  vm.registry.registerNative(new NativeClassDef('Ltest/TimerTick;', {
    super: 'Ljava/util/TimerTask;',
    methods: {
      'run()V': (self) => { self.runs = (self.runs || 0) + 1; },
    },
  }));
  const TIMER = 'Ljava/util/Timer;';
  const TASK = 'Ljava/util/TimerTask;';
  const timer = {};
  call(TIMER, '<init>()V', timer, []);
  const once = vm.allocateRawObject('Ltest/TimerTick;');
  call(TIMER, 'schedule(Ljava/util/TimerTask;J)V', timer, [once, 5n]);
  assert.equal(timer.scheduled.length, 1);
  const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  await wait(40);
  assert.equal(vm.registry.getPeer(once).runs, 1);
  assert.equal(timer.scheduled.length, 0);

  const repeating = vm.allocateRawObject('Ltest/TimerTick;');
  call(TIMER, 'schedule(Ljava/util/TimerTask;JJ)V', timer, [repeating, 5n, 15n]);
  await wait(65);
  const repeatPeer = vm.registry.getPeer(repeating);
  assert.ok(repeatPeer.runs >= 2);
  call(TIMER, 'cancel()V', timer, []);
  const runsAfterCancel = repeatPeer.runs;
  await wait(40);
  assert.equal(repeatPeer.runs, runsAfterCancel);

  const timer2 = {};
  call(TIMER, '<init>()V', timer2, []);
  const pending = vm.allocateRawObject('Ltest/TimerTick;');
  call(TIMER, 'schedule(Ljava/util/TimerTask;J)V', timer2, [pending, 60000n]);
  assert.equal(call(TASK, 'cancel()Z', vm.registry.getPeer(pending), []), 1);
  assert.equal(call(TIMER, 'purge()I', timer2, []), 1);
  assert.equal(timer2.scheduled.length, 0);
  call(TIMER, 'cancel()V', timer2, []);

  // InputStreamReader：字节流按字符集解码后参与 Reader 游标。
  const READER = 'Ljava/io/InputStreamReader;';
  const isrPeer = {};
  const stream = { $peer: { $streamData: new Uint8Array([0xe4, 0xbd, 0xa0, 0xe5, 0xa5, 0xbd]), $streamCursor: 0 } };
  call(READER, '<init>(Ljava/io/InputStream;)V', isrPeer, [stream]);
  assert.equal(call(READER, 'read()I', isrPeer), 0x4f60);
  const charBuffer = vm.newArray('[C', 2, []);
  assert.equal(call(READER, 'read([C)I', isrPeer, [charBuffer]), 1);
  assert.equal(charBuffer.$data[0], 0x597d);
  assert.equal(call(READER, 'read()I', isrPeer), -1);
  assert.equal(stream.$peer.$streamCursor, 6);
  const latinPeer = {};
  call(READER, '<init>(Ljava/io/InputStream;Ljava/lang/String;)V', latinPeer,
    [{ $peer: { $streamData: new Uint8Array([0xe9]), $streamCursor: 0 } }, 'ISO-8859-1']);
  assert.equal(call(READER, 'read()I', latinPeer), 0xe9);

  // Animation：时长、填充与启动状态都持久化在实例上。
  const ANIM = 'Landroid/view/animation/Animation;';
  const anim = { duration: 0 };
  call(ANIM, 'setDuration(J)V', anim, [300n]);
  assert.equal(call(ANIM, 'getDuration()J', anim), 300n);
  call(ANIM, 'setFillAfter(Z)V', anim, [1]);
  assert.equal(call(ANIM, 'getFillAfter()Z', anim), 1);
  call(ANIM, 'start()V', anim, []);
  assert.equal(call(ANIM, 'hasStarted()Z', anim), 1);
  call(ANIM, 'reset()V', anim, []);
  assert.equal(call(ANIM, 'hasStarted()Z', anim), 0);

  const VC = 'Landroid/view/ViewConfiguration;';
  assert.equal(stat(VC, 'getTapTimeout()I'), 100);
  assert.equal(stat(VC, 'getLongPressTimeout()I'), 500);
  assert.equal(stat('Landroid/media/MediaCodecList;', 'getCodecCount()I'), 4);

  // WifiManager / WifiInfo：虚拟网卡状态与 RSSI 换算。
  const WIFI = 'Landroid/net/wifi/WifiManager;';
  const WIFI_INFO = 'Landroid/net/wifi/WifiInfo;';
  const wifi = { vm };
  assert.equal(call(WIFI, 'isWifiEnabled()Z', wifi), 1);
  const info = call(WIFI, 'getConnectionInfo()Landroid/net/wifi/WifiInfo;', wifi);
  assert.equal(call(WIFI_INFO, 'getSSID()Ljava/lang/String;', info.$peer), '"apk.js"');
  const expectedIp = ((192 & 0xff) | (168 << 8) | (1 << 16) | (100 << 24)) >>> 0;
  assert.equal(call(WIFI_INFO, 'getIpAddress()I', info.$peer), expectedIp);
  assert.equal(call(WIFI_INFO, 'getWifiStandard()I', info.$peer), 6);
  assert.equal(stat(WIFI, 'calculateSignalLevel(II)I', [-50, 4]), 2);
  assert.equal(stat(WIFI, 'calculateSignalLevel(II)I', [-30, 4]), 4);
  assert.equal(stat(WIFI, 'calculateSignalLevel(II)I', [-100, 4]), 0);
  assert.equal(call(WIFI, 'setWifiEnabled(Z)Z', wifi, [0]), 1);
  assert.equal(call(WIFI, 'isWifiEnabled()Z', wifi), 0);
  const offline = call(WIFI, 'getConnectionInfo()Landroid/net/wifi/WifiInfo;', wifi);
  assert.equal(call(WIFI_INFO, 'getNetworkId()I', offline.$peer), -1);
  call(WIFI, 'setWifiEnabled(Z)Z', wifi, [1]);
  assert.equal(call(WIFI, 'isWifiEnabled()Z', wifi), 1);

  // ByteOrder / Base64：字节序与编解码是真实计算。
  const BO = 'Ljava/nio/ByteOrder;';
  const nativeOrder = stat(BO, 'nativeOrder()Ljava/nio/ByteOrder;');
  const expectedOrder = (() => {
    const buffer = new ArrayBuffer(2);
    new DataView(buffer).setInt16(0, 0x0102, true);
    return new Int16Array(buffer)[0] === 0x0102 ? 'LITTLE_ENDIAN' : 'BIG_ENDIAN';
  })();
  assert.equal(call(BO, 'toString()Ljava/lang/String;', nativeOrder.$peer), expectedOrder);
  const BASE64 = 'Landroid/util/Base64;';
  assert.equal(stat(BASE64, 'encodeToString([BI)Ljava/lang/String;', [vm.newArray('[B', 3, [1, 2, 3]), 2]), 'AQID');
  const decoded = stat(BASE64, 'decode(Ljava/lang/String;I)[B', ['AQID', 0]);
  assert.deepEqual(decoded.$data, [1, 2, 3]);
  const urlSafe = stat(BASE64, 'encodeToString([BI)Ljava/lang/String;',
    [vm.newArray('[B', 3, [0xfb, 0xff, 0xbf]), 10]);
  assert.deepEqual(stat(BASE64, 'decode(Ljava/lang/String;I)[B', [urlSafe, 8]).$data, [0xfb, 0xff, 0xbf]);

  // NetworkInterface：wlan0 / lo 与 MAC、IP 都来自同一份虚拟网卡状态。
  const NI = 'Ljava/net/NetworkInterface;';
  const enumeration = stat(NI, 'getNetworkInterfaces()Ljava/util/Enumeration;');
  const first = call('Ljava/util/Enumeration;', 'nextElement()Ljava/lang/Object;', enumeration.$peer);
  assert.equal(call(NI, 'getName()Ljava/lang/String;', first.$peer), 'wlan0');
  assert.equal(call(NI, 'getMTU()I', first.$peer), 1500);
  const mac = call(NI, 'getHardwareAddress()[B', first.$peer);
  assert.deepEqual(mac.$data, [0x02, 0, 0, 0, 0, 1]);
  const addresses = call(NI, 'getInetAddresses()Ljava/util/Enumeration;', first.$peer);
  const inet = call('Ljava/util/Enumeration;', 'nextElement()Ljava/lang/Object;', addresses.$peer);
  assert.equal(call('Ljava/net/InetAddress;', 'getHostAddress()Ljava/lang/String;', inet.$peer), '192.168.1.100');
  assert.equal(call(NI, 'isUp()Z', first.$peer), 1);
  const second = call('Ljava/util/Enumeration;', 'nextElement()Ljava/lang/Object;', enumeration.$peer);
  assert.equal(call(NI, 'getName()Ljava/lang/String;', second.$peer), 'lo');
  assert.equal(call(NI, 'isLoopback()Z', second.$peer), 1);

  // BigInteger：valueOf/toByteArray 走二进制补码。
  const BIG = 'Ljava/math/BigInteger;';
  const big = stat(BIG, 'valueOf(J)Ljava/math/BigInteger;', [123456789012345n]);
  assert.equal(call(BIG, 'toString()Ljava/lang/String;', big.$peer), '123456789012345');
  const roundTrip = {};
  call(BIG, '<init>([B)V', roundTrip, [call(BIG, 'toByteArray()[B', big.$peer)]);
  assert.equal(roundTrip.value, 123456789012345n);
  assert.deepEqual(call(BIG, 'toByteArray()[B', stat(BIG, 'valueOf(J)Ljava/math/BigInteger;', [128n]).$peer).$data,
    [0, 128]);
  assert.deepEqual(call(BIG, 'toByteArray()[B', stat(BIG, 'valueOf(J)Ljava/math/BigInteger;', [-128n]).$peer).$data,
    [128]);
  const sum = call(BIG, 'add(Ljava/math/BigInteger;)Ljava/math/BigInteger;', big.$peer,
    [stat(BIG, 'valueOf(J)Ljava/math/BigInteger;', [1n])]);
  assert.equal(call(BIG, 'toString()Ljava/lang/String;', sum.$peer), '123456789012346');

  // SpannableStringBuilder / ImageSpan：文本与 span 区间是真实状态。
  const SSB = 'Landroid/text/SpannableStringBuilder;';
  const builder = {};
  call(SSB, '<init>(Ljava/lang/CharSequence;)V', builder, ['hello']);
  call(SSB, 'append(Ljava/lang/CharSequence;)Landroid/text/SpannableStringBuilder;', builder, [' world']);
  assert.equal(call(SSB, 'toString()Ljava/lang/String;', builder), 'hello world');
  assert.equal(call(SSB, 'length()I', builder), 11);
  const span = { $nativeClass: 'Landroid/text/style/StyleSpan;' };
  call(SSB, 'setSpan(Ljava/lang/Object;III)V', builder, [span, 0, 5, 33]);
  assert.equal(call(SSB, 'getSpanStart(Ljava/lang/Object;)I', builder, [span]), 0);
  assert.equal(call(SSB, 'getSpanEnd(Ljava/lang/Object;)I', builder, [span]), 5);
  assert.equal(call(SSB, 'getSpans(IILjava/lang/Class;)[Ljava/lang/Object;', builder, [0, 5, null]).$data.length, 1);
  call(SSB, 'replace(IILjava/lang/CharSequence;)Landroid/text/SpannableStringBuilder;', builder, [6, 11, 'there']);
  assert.equal(call(SSB, 'toString()Ljava/lang/String;', builder), 'hello there');
  const imageSpan = {};
  const drawable = { $nativeClass: 'Landroid/graphics/drawable/ColorDrawable;' };
  call('Landroid/text/style/ImageSpan;', '<init>(Landroid/graphics/drawable/Drawable;)V', imageSpan, [drawable]);
  assert.equal(call('Landroid/text/style/ImageSpan;', 'getDrawable()Landroid/graphics/drawable/Drawable;', imageSpan), drawable);

  // <view class="..."> 必须按 class 属性实例化，而不是当成 android.widget.view。
  const inflater = new LayoutInflater({ vm, getResources: () => ({}) });
  const inflated = inflater.createView({
    name: 'view',
    attrs: [{ name: 'class', value: 'android.widget.TextView', rawValue: 'android.widget.TextView' }],
  });
  assert.ok(inflated instanceof TextView);

  // Settings 的静态读取 API 与写入存储共享同一份状态。
  const SECURE = 'Landroid/provider/Settings$Secure;';
  call(SECURE, 'putString(Landroid/content/ContentResolver;Ljava/lang/String;Ljava/lang/String;)Z', {},
    [null, 'round99_key', 'round99_value']);
  assert.equal(stat(SECURE, 'getString(Landroid/content/ContentResolver;Ljava/lang/String;)Ljava/lang/String;',
    [null, 'round99_key']), 'round99_value');
  assert.equal(stat(SECURE, 'getInt(Landroid/content/ContentResolver;Ljava/lang/String;I)I',
    [null, 'round99_missing', 42]), 42);

  // MediaDrm：支持的方案可以查询能力，未知方案返回 false。
  const DRM = 'Landroid/media/MediaDrm;';
  const widevine = { $peer: { text: 'edef8ba9-79d6-4ace-a3c8-27dcd51d21ed' } };
  assert.equal(stat(DRM, 'isCryptoSchemeSupported(Ljava/util/UUID;)Z', [widevine]), 1);
  assert.equal(stat(DRM, 'isCryptoSchemeSupported(Ljava/util/UUID;)Z',
    [{ $peer: { text: '00000000-0000-0000-0000-000000000000' } }]), 0);
  const drmPeer = {};
  call(DRM, '<init>(Ljava/util/UUID;)V', drmPeer, [widevine]);
  assert.equal(call(DRM, 'getPropertyString(Ljava/lang/String;)Ljava/lang/String;', drmPeer, ['vendor']), 'Google');
  assert.equal(call(DRM, 'getPropertyByteArray(Ljava/lang/String;)[B', drmPeer, ['deviceUniqueId']).$data.length > 0, true);

  // AnimationUtils / AnimatorInflater：按 XML 节点生成真实内插器与状态列表动画。
  const previousResources = vm.resources;
  vm.resources = {
    getLayout: (id) => (id === 1
      ? {
        root: {
          name: 'pathInterpolator',
          attrs: [
            { name: 'controlX1', value: 0.4 }, { name: 'controlY1', value: 0 },
            { name: 'controlX2', value: 0.2 }, { name: 'controlY2', value: 1 },
          ],
        },
      }
      : {
        root: {
          name: 'selector',
          children: [
            {
              type: 'element', name: 'item', attrs: [{ name: 'state_pressed', value: true }],
              children: [{ type: 'element', name: 'objectAnimator' }],
            },
            {
              type: 'element', name: 'item', attrs: [],
              children: [{ type: 'element', name: 'objectAnimator' }],
            },
          ],
        },
      }),
    table: { getEntry: (id) => (id === 0x010100a7 ? { key: 'state_pressed' } : null) },
  };
  const interpolator = stat('Landroid/view/animation/AnimationUtils;',
    'loadInterpolator(Landroid/content/Context;I)Landroid/view/animation/Interpolator;', [null, 1]);
  assert.equal(interpolator.$peer.x1, 0.4);
  assert.equal(interpolator.$peer.y2, 1);
  const middle = Number(call('Landroid/view/animation/PathInterpolator;', 'getInterpolation(F)F',
    interpolator.$peer, [0.5]));
  assert.ok(middle > 0 && middle < 1);
  const stateAnimator = stat('Landroid/animation/AnimatorInflater;',
    'loadStateListAnimator(Landroid/content/Context;I)Landroid/animation/StateListAnimator;', [null, 2]);
  assert.equal(stateAnimator.$peer.items.length, 2);
  call('Landroid/animation/StateListAnimator;', 'setState([I)V', stateAnimator.$peer, [intArray([0x010100a7])]);
  assert.equal(stateAnimator.$peer.current.states.state_pressed, true);
  call('Landroid/animation/StateListAnimator;', 'jumpToCurrentState()V', stateAnimator.$peer, []);
  assert.equal(stateAnimator.$peer.jumped, true);
  vm.resources = previousResources;
  const fallback = stat('Landroid/view/animation/AnimationUtils;',
    'loadInterpolator(Landroid/content/Context;I)Landroid/view/animation/Interpolator;', [null, 0x7f999999]);
  assert.equal(vm.registry.classNameOf(fallback), 'Landroid/view/animation/AccelerateDecelerateInterpolator;');

  const observerPeer = {};
  call('Landroid/database/ContentObserver;', '<init>(Landroid/os/Handler;)V', observerPeer,
    [{ $nativeClass: 'Landroid/os/Handler;' }]);
  assert.equal(observerPeer.handler.$nativeClass, 'Landroid/os/Handler;');
}

/* 末尾：AOSP 默认值、JDK 集合/格式化器回归 */
{
  // AOSP 默认 gravity：TextView/LinearLayout 为 TOP|START，FrameLayout 前景重力为 FILL
  assert.equal(new TextView(null).gravity, 0x800033, 'TextView 默认 Gravity.TOP|START');
  assert.equal(new LinearLayout(null).gravity, 0x800033, 'LinearLayout 默认 Gravity.TOP|START');
  assert.equal(new FrameLayout(null).foregroundGravity, 0x77, 'FrameLayout 默认 foregroundGravity = Gravity.FILL');

  // getSuggestedMinimum* 取 minWidth/minHeight 与背景 intrinsic 的较大者
  const suggested = new View(null);
  suggested.minWidth = 10;
  suggested.minHeight = 20;
  suggested.background = { bitmap: { width: 42, height: 64 } };
  assert.equal(suggested.getSuggestedMinimumWidth(), 42);
  assert.equal(suggested.getSuggestedMinimumHeight(), 64);

  // Collection 继承 Iterable：for-each 依赖 ArrayList → Iterable 的可赋值性
  assert.equal(vm.registry.isAssignable('Ljava/util/ArrayList;', 'Ljava/lang/Iterable;'), true);

  // Pattern.split：limit 0 去掉尾部空串，负数保留
  const PAT = 'Ljava/util/regex/Pattern;';
  const comma = stat(PAT, 'compile(Ljava/lang/String;)Ljava/util/regex/Pattern;', [',']);
  assert.deepEqual(call(PAT, 'split(Ljava/lang/CharSequence;I)[Ljava/lang/String;', comma.$peer, ['a,b,', 0]).$data, ['a', 'b']);
  assert.deepEqual(call(PAT, 'split(Ljava/lang/CharSequence;I)[Ljava/lang/String;', comma.$peer, ['a,b,', -1]).$data, ['a', 'b', '']);

  // TreeMap：自然序 firstKey/lastKey
  const TREE = 'Ljava/util/TreeMap;';
  const tree = new (defOf(TREE).ctor)(vm, vm.allocateRawObject(TREE));
  call(TREE, 'put(Ljava/lang/Object;Ljava/lang/Object;)Ljava/lang/Object;', tree, ['b', 2]);
  call(TREE, 'put(Ljava/lang/Object;Ljava/lang/Object;)Ljava/lang/Object;', tree, ['a', 1]);
  assert.equal(call(TREE, 'firstKey()Ljava/lang/Object;', tree), 'a');
  assert.equal(call(TREE, 'lastKey()Ljava/lang/Object;', tree), 'b');

  // DateTimeFormatter ISO 常量必须非空（表达式库静态初始化会 requireNonNull）
  const DTF = 'Ljava/time/format/DateTimeFormatter;';
  const formatterFields = defOf(DTF).staticFields;
  assert.ok(formatterFields.has('ISO_DATE_TIME:Ljava/time/format/DateTimeFormatter;'));
  assert.ok(formatterFields.has('RFC_1123_DATE_TIME:Ljava/time/format/DateTimeFormatter;'));

  // AbstractMap.SimpleImmutableEntry：Map 遍历与 EvalEx 词典都依赖
  const ENTRY = 'Ljava/util/AbstractMap$SimpleImmutableEntry;';
  const ENTRY_IFACE = 'Ljava/util/Map$Entry;';
  const entry = new (defOf(ENTRY).ctor)(vm, vm.allocateRawObject(ENTRY));
  call(ENTRY, '<init>(Ljava/lang/Object;Ljava/lang/Object;)V', entry, ['k', 1]);
  assert.equal(call(ENTRY_IFACE, 'getKey()Ljava/lang/Object;', entry), 'k');
  assert.equal(call(ENTRY_IFACE, 'getValue()Ljava/lang/Object;', entry), 1);

  // Arrays.stream + Collectors.toList：流式收集保持顺序
  const ARR = 'Ljava/util/Arrays;';
  const STREAM = 'Ljava/util/stream/Stream;';
  const items = vm.newArray('[Ljava/lang/Object;', 3, ['a', 'b', 'c']);
  const stream = stat(ARR, 'stream([Ljava/lang/Object;)Ljava/util/stream/Stream;', [items]);
  const collector = stat('Ljava/util/stream/Collectors;', 'toList()Ljava/util/stream/Collector;', []);
  const collected = call(STREAM, 'collect(Ljava/util/stream/Collector;)Ljava/lang/Object;', stream.$peer, [collector]);
  assert.deepEqual((collected.$peer ?? collected).items, ['a', 'b', 'c']);
  assert.equal(call(STREAM, 'count()J', stream.$peer), 3);

  // Optional.of/orElse
  const OPT = 'Ljava/util/Optional;';
  const present = stat(OPT, 'of(Ljava/lang/Object;)Ljava/util/Optional;', ['x']);
  assert.equal(call(OPT, 'isPresent()Z', present.$peer), 1);
  assert.equal(call(OPT, 'orElse(Ljava/lang/Object;)Ljava/lang/Object;', present.$peer, ['y']), 'x');
}

/* 桩函数接入真实功能：AttributeSet 属性、ViewGroup 焦点、Dialog 外部点击、EdgeEffect 绘制 */
{
  // AttributeSet：class/id/style 按 AOSP 语义从属性集读取
  const ATTR_SET = 'Landroid/util/AttributeSet;';
  const attrSet = vm.allocateRawObject(ATTR_SET);
  attrSet.$attrNode = {
    attrs: [
      { name: 'class', value: 'com.example.CustomView' },
      { name: 'android:id', value: '@+id/list' },
      { name: 'style', value: 0, dataType: 0x01, data: 0x7f0b0003 },
    ],
  };
  assert.equal(call(ATTR_SET, 'getClassAttribute()Ljava/lang/String;', attrSet), 'com.example.CustomView');
  assert.equal(call(ATTR_SET, 'getIdAttribute()Ljava/lang/String;', attrSet), '@+id/list');
  assert.equal(call(ATTR_SET, 'getStyleAttribute()I', attrSet), 0x7f0b0003);
  const emptyAttrs = vm.allocateRawObject(ATTR_SET);
  assert.equal(call(ATTR_SET, 'getClassAttribute()Ljava/lang/String;', emptyAttrs), null);
  assert.equal(call(ATTR_SET, 'getStyleAttribute()I', emptyAttrs), 0);

  // ViewGroup：焦点子视图与按方向的 focusSearch
  const VG = 'Landroid/view/ViewGroup;';
  const group = new FrameLayout(null);
  const left = new FrameLayout(null);
  const right = new FrameLayout(null);
  left.layout(0, 0, 100, 100);
  right.layout(200, 0, 300, 100);
  left.focusable = true;
  right.focusable = true;
  group.addView(left);
  group.addView(right);
  const groupPeer = { view: group };
  group.focusedChild = left;
  const focusedChild = call(VG, 'getFocusedChild()Landroid/view/View;', groupPeer);
  assert.equal(focusedChild?.$view, left, 'getFocusedChild 返回真实焦点子视图');
  assert.equal(call(VG, 'focusSearch(Landroid/view/View;I)Landroid/view/View;', groupPeer, [focusedChild, 66])?.$view,
    right, 'focusSearch(RIGHT) 命中右侧可聚焦项');
  assert.equal(call(VG, 'focusSearch(Landroid/view/View;I)Landroid/view/View;', groupPeer, [focusedChild, 17]),
    null, '左侧没有可聚焦项时返回 null');
  assert.equal(call('Landroid/view/View;', 'focusSearch(I)Landroid/view/View;', { view: left }, [66])?.$view,
    right, 'View.focusSearch 沿父链回到根容器查找');

  // ViewGroup：layoutMode / descendantFocusability / transitionGroup 落到宿主状态
  assert.equal(call(VG, 'getLayoutMode()I', groupPeer), -1, 'LAYOUT_MODE_UNDEFINED');
  call(VG, 'setLayoutMode(I)V', groupPeer, [1]);
  assert.equal(call(VG, 'getLayoutMode()I', groupPeer), 1);
  const bareGroupPeer = { view: new FrameLayout(null) };
  assert.equal(call(VG, 'getDescendantFocusability()I', bareGroupPeer), 0x20000, 'FOCUS_BEFORE_DESCENDANTS');
  call(VG, 'setDescendantFocusability(I)V', bareGroupPeer, [0x60000]);
  assert.equal(call(VG, 'getDescendantFocusability()I', bareGroupPeer), 0x60000);
  assert.equal(call(VG, 'isTransitionGroup()Z', groupPeer), true, '含子项的容器默认是过渡组');
  call(VG, 'setTransitionGroup(Z)V', groupPeer, [false]);
  assert.equal(call(VG, 'isTransitionGroup()Z', groupPeer), false);

  // Paint：dither/filterBitmap/subpixelText 保存到画笔状态
  const PAINT = 'Landroid/graphics/Paint;';
  const paint = vm.instantiate(PAINT, []);
  call(PAINT, 'setFilterBitmap(Z)V', paint, [true]);
  call(PAINT, 'setDither(Z)V', paint, [true]);
  call(PAINT, 'setSubpixelText(Z)V', paint, [true]);
  assert.equal(call(PAINT, 'isFilterBitmap()Z', paint), true);
  assert.equal(call(PAINT, 'isDither()Z', paint), true);
  assert.equal(call(PAINT, 'isSubpixelText()Z', paint), true);

  // Dialog：外部点击开关与 cancelable 是两套状态（AOSP 语义）
  const DIALOG = 'Landroid/app/Dialog;';
  const dialogPeer = vm.instantiate(DIALOG, []).$peer;
  assert.equal(dialogPeer.cancelable, true);
  assert.equal(dialogPeer.canceledOnTouchOutside, true, 'Dialog 默认允许外部点击取消');
  call(DIALOG, 'setCanceledOnTouchOutside(Z)V', dialogPeer, [false]);
  assert.equal(dialogPeer.canceledOnTouchOutside, false);
  assert.equal(dialogPeer.cancelable, true, '关闭外部点击不会改 cancelable');
  call(DIALOG, 'setCancelable(Z)V', dialogPeer, [false]);
  assert.equal(dialogPeer.canceledOnTouchOutside, false, 'setCancelable(false) 同时关闭外部点击');

  // Context：壁纸期望尺寸取屏幕尺寸
  const savedScreen = vm.screen;
  vm.screen = { width: 720, height: 1280, density: 1 };
  assert.equal(call('Landroid/content/Context;', 'getWallpaperDesiredMinimumWidth()I', null), 720);
  assert.equal(call('Landroid/content/Context;', 'getWallpaperDesiredMinimumHeight()I', null), 1280);
  vm.screen = savedScreen;

  // EdgeEffect：onPull 后 draw 真正画辉光，并按时间衰减到结束
  const EDGE = 'Landroid/widget/EdgeEffect;';
  const edgePeer = vm.instantiate(EDGE, []).$peer;
  call(EDGE, 'setSize(II)V', edgePeer, [200, 400]);
  assert.equal(call(EDGE, 'isFinished()Z', edgePeer), 1);
  call(EDGE, 'onPull(F)V', edgePeer, [0.6]);
  assert.equal(call(EDGE, 'isFinished()Z', edgePeer), 0);
  const painted = { gradients: 0, rects: 0 };
  const canvasObject = vm.allocateRawObject('Landroid/graphics/Canvas;');
  canvasObject.$peer = {
    canvas: {
      save() {},
      restore() {},
      createLinearGradient() { painted.gradients += 1; return { addColorStop() {} }; },
      fillRect() { painted.rects += 1; },
    },
  };
  assert.equal(call(EDGE, 'draw(Landroid/graphics/Canvas;)Z', edgePeer, [canvasObject]), 1);
  assert.equal(painted.gradients, 1, '辉光使用线性渐变');
  assert.equal(painted.rects, 1, '辉光填充到画布');

  // Property：单一注册（check:duplicates 必须通过），保留 of/toString 与子类 setValue 派发
  const PROP = 'Landroid/util/Property;';
  const propDef = defOf(PROP);
  assert.ok(propDef.staticMethods.has('of(Ljava/lang/Class;Ljava/lang/Class;Ljava/lang/String;)Landroid/util/Property;'), 'Property.of 必须存在');
  const stringClass = vm.getClassObject('Ljava/lang/String;');
  const madeProp = propDef.staticMethods.get('of(Ljava/lang/Class;Ljava/lang/Class;Ljava/lang/String;)Landroid/util/Property;')(null, [stringClass, stringClass, 'alpha'], vm);
  assert.equal(propDef.methods.get('getName()Ljava/lang/String;')(madeProp.$peer, [], vm), 'alpha');
  assert.equal(propDef.methods.get('toString()Ljava/lang/String;')(madeProp.$peer, [], vm), 'Property{alpha}');

  // 协变返回类型：FrameLayout.generateDefaultLayoutParams 返回子类 LayoutParams，
  // 通过父类 proto 查询时也必须命中 FrameLayout 自身实现（MATCH_PARENT 而非 WRAP_CONTENT）。
  const frameDef = defOf('Landroid/widget/FrameLayout;');
  const frameDefault = frameDef.findInstanceMethod('generateDefaultLayoutParams', '()Landroid/view/ViewGroup$LayoutParams;');
  assert.ok(frameDefault, '按父类返回类型也应找到 FrameLayout 的默认 LayoutParams 实现');
  const frameLp = frameDefault({}, [], vm);
  assert.equal(frameLp.$layoutParams.width, -1, 'FrameLayout 默认宽度为 MATCH_PARENT');
  assert.equal(frameLp.$layoutParams.height, -1, 'FrameLayout 默认高度为 MATCH_PARENT');
}

/* 原生运行器：虚拟时钟、文件 I/O 与 GPU 帧耗时模型 */
{
  const { NativeRuntime } = await import('../src/native/runtime.js');
  const rt = new NativeRuntime({}, {});
  const cpu = { r: new Uint32Array(16), memory: rt.memory, instructionCount: 0 };

  // 虚拟 CPU 速率：默认 10ns/指令，advanceClock 按指令增量推进
  assert.equal(rt.virtualNsPerInstruction, 10, '默认虚拟 CPU 速率为 10ns/指令');
  cpu.instructionCount = 100;
  const t0 = rt.virtualTimeNs;
  rt.advanceClock(cpu);
  assert.equal(rt.virtualTimeNs - t0, 1000, '100 条指令推进 1000ns');
  cpu.instructionCount = 150;
  rt.advanceClock(cpu);
  assert.equal(rt.virtualTimeNs - t0, 1500, '增量推进，不重复计费');

  // 文件 I/O 按字节计入虚拟耗时，内部存储与 SD 卡速率不同
  const io0 = rt.virtualTimeNs;
  rt.chargeFileIo('/data/local/tmp/bench', 1000);
  rt.chargeFileIo('/sdcard/bench', 1000);
  assert.ok(Math.abs((rt.virtualTimeNs - io0) - (1000 * 0.9 + 1000 * 2.6)) < 1e-6, '内部存储与 SD 卡按不同速率计费');
  const io1 = rt.virtualTimeNs;
  rt.chargeFileIo('/data/local/tmp/bench', 0);
  assert.equal(rt.virtualTimeNs, io1, '零字节不计费');

  // VFS 写入计入耗时，并维护逻辑长度
  const fd = rt.openFile('/data/local/tmp/io-test', 0x42, 0o644);
  assert.ok(fd > 0, 'openFile 应返回有效 fd');
  const buf = rt.memory.alloc(4096, 8);
  rt.memory.fill(buf, 0xab, 4096);
  const io2 = rt.virtualTimeNs;
  assert.equal(rt.writeFd(fd, buf, 4096, rt.memory), 4096);
  assert.ok(Math.abs((rt.virtualTimeNs - io2) - 4096 * 0.9) < 1e-6, '写入按字节计入虚拟耗时');
  assert.equal(rt.fileLength(rt.vfs.get('/data/local/tmp/io-test')), 4096, '逻辑长度为 4096');
  assert.equal(rt.readFd(fd, buf, 4096, rt.memory), 0, '已到文件末尾');
  rt.seekFd(fd, 0, 0);
  assert.equal(rt.readFd(fd, buf, 4096, rt.memory), 4096, '回退后可完整读回');
  rt.closeFd(fd);

  // 垂直同步：相邻两帧至少间隔一个刷新周期
  rt.beginGpuFrame();
  const f0 = rt.virtualTimeNs;
  rt.beginGpuFrame();
  assert.equal(rt.virtualTimeNs - f0, rt.gpuFrameIntervalNs, '帧间隔受 60Hz 垂直同步约束');
  rt.endGpuFrame();
  const f1 = rt.virtualTimeNs;
  rt.beginGpuFrame();
  assert.equal(rt.virtualTimeNs, f1, 'endGpuFrame 后不再强制帧间隔');

  // GL 桩按绘制调用与顶点数量计费，清屏按视口像素计费
  cpu.r[1] = 300;
  const d0 = rt.virtualTimeNs;
  rt.invokeStub(rt.resolveSymbol('glDrawElements'), cpu);
  assert.equal(rt.virtualTimeNs - d0, rt.gpuNsPerDrawCall + 300 * rt.gpuNsPerVertex, 'glDrawElements 按索引数计费');
  cpu.r[2] = 300;
  const d1 = rt.virtualTimeNs;
  rt.invokeStub(rt.resolveSymbol('glDrawArrays'), cpu);
  assert.equal(rt.virtualTimeNs - d1, rt.gpuNsPerDrawCall + 300 * rt.gpuNsPerVertex, 'glDrawArrays 按顶点数计费');
  cpu.r[2] = 720;
  cpu.r[3] = 1520;
  rt.invokeStub(rt.resolveSymbol('glViewport'), cpu);
  const c0 = rt.virtualTimeNs;
  rt.invokeStub(rt.resolveSymbol('glClear'), cpu);
  assert.equal(rt.virtualTimeNs - c0, 720 * 1520 * rt.gpuNsPerClearPixel, 'glClear 按视口像素计费');
}

/* dex 解释器：return-wide 必须同时支持 long 与 double */
{
  const { DexInterpreter } = await import('../src/runtime/interpreter.js');
  const interpreter = new DexInterpreter({ pendingException: null });
  // return-wide v2（参数占 v2/v3）
  const insns = new Uint16Array([0x0210]);
  const wideMethod = (returnType, parameters) => ({
    classDesc: 'LTest;',
    name: 'w',
    isStatic: true,
    proto: { parameters, returnType },
    code: { registersSize: 4, insSize: 2, insns, tries: [] },
  });
  const doubleResult = interpreter.execute(wideMethod('D', ['D']), null, [10611.718]);
  assert.equal(typeof doubleResult, 'number', 'double 返回值不能被截断成 long');
  assert.equal(doubleResult, 10611.718, 'double 返回值保持原值');
  const longResult = interpreter.execute(wideMethod('J', ['J']), null, [10612n]);
  assert.equal(typeof longResult, 'bigint', 'long 返回值保持 BigInt');
  assert.equal(longResult, 10612n);
}

/* ContentResolver.insert：返回带自增行号的新 URI */
{
  const { uriObject } = await import('../src/framework/webkit.js');
  const resolverDef = defOf('Landroid/content/ContentResolver;');
  const insert = resolverDef.methods.get('insert(Landroid/net/Uri;Landroid/content/ContentValues;)Landroid/net/Uri;');
  const self = {};
  const base = uriObject(vm, 'content://com.example.provider/bench');
  const first = insert(self, [base], vm);
  const second = insert(self, [base], vm);
  const lastSegment = (uri) => uri?.$peer?.$path?.split('/').filter(Boolean).pop();
  assert.equal(lastSegment(first), '1', '第一次插入返回行号 1');
  assert.equal(lastSegment(second), '2', '行号自增');
  assert.equal(insert(self, [null], vm), null, '空 URI 返回 null');
}

/* Context.TELEPHONY_SERVICE 常量值为 "phone" */
{
  const telephony = vm.getSystemService('phone');
  assert.ok(telephony, 'getSystemService("phone") 必须返回 TelephonyManager');
  assert.equal(telephony.$nativeClass, 'Landroid/telephony/TelephonyManager;');
  const byShortName = vm.getSystemService('telephony');
  assert.equal(byShortName.$nativeClass, 'Landroid/telephony/TelephonyManager;');
  assert.equal(vm.getSystemService('definitely_not_a_service'), null, '未知服务返回 null');
}

/*
 * View.measure → LayoutParams.resolveLayoutDirection 派发。
 *
 * AOSP 的 View.measure() 会先 resolveRtlPropertiesIfNeeded()，其中
 * resolveLayoutParams() 把布局方向交给 LayoutParams。ConstraintLayout 的
 * LayoutParams.resolveLayoutDirection() 依赖这次调用把 start/end 约束
 * 解析成 left/right；漏掉它，0dp + start/end 的控件会被 solver 算成 0 宽
 * （Markor 引导页整页 0 宽）。这里用真实的宿主 View + 探针 LayoutParams
 * 验证派发与去重。
 */
{
  const PROBE = 'Ltest/ProbeLayoutParams;';
  vm.registry.registerNative(new NativeClassDef(PROBE, {
    super: 'Landroid/view/ViewGroup$LayoutParams;',
    methods: {
      'resolveLayoutDirection(I)V': (self, [direction]) => {
        self.resolved = direction | 0;
        self.calls = (self.calls || 0) + 1;
      },
    },
  }));
  const view = new View(null);
  view.vm = vm;
  const probe = vm.allocateRawObject(PROBE);
  view.$layoutParamsObject = probe;
  view.setLayoutDirection(0);
  view.resolveLayoutParamsDirection();
  assert.equal(probe.$peer.resolved, 0, '方向应传给 LayoutParams');
  assert.equal(probe.$peer.calls, 1);
  view.resolveLayoutParamsDirection();
  assert.equal(probe.$peer.calls, 1, '同一方向不重复派发');
  view.setLayoutDirection(1);
  view.resolveLayoutParamsDirection();
  assert.equal(probe.$peer.resolved, 1, '方向变化后重新解析');
  assert.equal(probe.$peer.calls, 2);

  // 没有 LayoutParams 或普通 JS 参数对象时静默跳过（不能抛异常打断 measure）。
  const bare = new View(null);
  bare.vm = vm;
  bare.resolveLayoutParamsDirection();
  bare.$layoutParamsObject = { width: 1, height: 1 };
  bare.resolveLayoutParamsDirection();
}

/* MarginLayoutParams.resolveLayoutDirection 把 INHERIT 固化为 LTR/RTL */
{
  const MLP = 'Landroid/view/ViewGroup$MarginLayoutParams;';
  const inherit = { object: { $layoutParams: { width: -2, height: -2 } } };
  assert.equal(call(MLP, 'getLayoutDirection()I', inherit), -1, '默认是 INHERIT');
  call(MLP, 'resolveLayoutDirection(I)V', inherit, [0]);
  assert.equal(inherit.object.$layoutParams.resolvedLayoutDirection, 0);
  assert.equal(call(MLP, 'getLayoutDirection()I', inherit), 0, '解析后 getLayoutDirection 读到 LTR');
  assert.equal(call(MLP, 'isLayoutRtl()Z', inherit), 0);
  call(MLP, 'resolveLayoutDirection(I)V', inherit, [1]);
  assert.equal(call(MLP, 'getLayoutDirection()I', inherit), 1, 'AOSP：resolve 直接覆盖方向');
  assert.equal(call(MLP, 'isLayoutRtl()Z', inherit), 1);
  const rtl = { object: { $layoutParams: { width: -2, height: -2 } } };
  call(MLP, 'resolveLayoutDirection(I)V', rtl, [7]);
  assert.equal(call(MLP, 'getLayoutDirection()I', rtl), -1, '非法方向被忽略');
}

console.log('framework state OK');
