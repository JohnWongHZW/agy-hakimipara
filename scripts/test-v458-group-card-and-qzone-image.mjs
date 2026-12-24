import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createGroupMemberAndReplyResolver } from '../src/bridge/group-member-reply-resolver.js';
import { createSnapshotAndNoticesRuntime } from '../src/bridge/social-v2-snapshot-and-notices.js';
import { createSendChainAndPromptQueue } from '../src/bridge/qq-send-chain-and-prompt-queue.js';
import { DEFAULT_QZONE_CONFIG, normalizeQzoneConfig } from '../src/qzone-client.js';
import { createCompanionAndSlowRuntime } from '../src/bridge/companion-and-slow-runtime.js';
import { isGroupSessionKey, parsePlatformKey } from '../src/platform-key.js';

test('Issue #246: 群聊身份提示词注入当前群名片与群名称，且名字唤醒识别群名片', async () => {
  const resolver = createGroupMemberAndReplyResolver({
    getBotForKey: () => ({
      getGroupMemberInfo: async (_gid, uid) => ({
        user_id: uid,
        card: '测试群小猫',
        nickname: '全局哈基米',
      }),
    }),
    segmentsToText: () => '',
    extractMediaFromSegments: () => [],
    rememberSeenForwardIds: () => {},
    log: () => {},
  });

  // 未预热前返回空
  assert.equal(resolver.getCachedGroupMemberName('qq:group:123456', '469508057'), '');
  // 预热后命中群名片缓存
  const fetched = await resolver.resolveGroupMemberName('qq:group:123456', '469508057', 'qq');
  assert.equal(fetched, '测试群小猫');
  assert.equal(resolver.getCachedGroupMemberName('qq:group:123456', '469508057'), '测试群小猫');

  // selfIdentityTextV2 注入当前群名称、群名片与 QQ 昵称
  const snapRuntime = createSnapshotAndNoticesRuntime({
    STATE_DIR: os.tmpdir(),
    SEND_TIMEOUT_MS: 5000,
    getCfg: () => ({}),
    getCurrentMode: () => 'reserved2',
    getSocialV2: () => ({ conversations: new Map() }),
    getSelfUserId: () => '469508057',
    getSelfDisplayName: () => '全局哈基米',
    getCachedSelfGroupCard: (k) => resolver.getCachedGroupMemberName(k, '469508057'),
    getGroupNameByKey: (k) => (k === 'qq:group:123456' ? '周末摸鱼群' : ''),
    parsePlatformKey,
    isGroupSessionKey,
  });

  const groupIdentity = snapRuntime.selfIdentityTextV2('qq:group:123456');
  assert.match(groupIdentity, /周末摸鱼群/, '群聊身份头应包含当前群名称');
  assert.match(groupIdentity, /测试群小猫/, '群聊身份头应包含当前群名片');
  assert.match(groupIdentity, /全局哈基米/, '群聊身份头应保留全局 QQ 昵称');

  const privIdentity = snapRuntime.selfIdentityTextV2('qq:private:84047590');
  assert.doesNotMatch(privIdentity, /测试群小猫/, '私聊不应串入群名片');
  assert.match(privIdentity, /全局哈基米/);

  // getSelfNickCandidates 包含群名片以支持不 @ 直呼群名片唤醒
  const sendChain = createSendChainAndPromptQueue({
    SEND_TIMEOUT_MS: 5000,
    QUEUE_MAX: 10,
    KNOWN_AGENT_TOKENS: new Set(),
    EXTRA_PROTECTED_TOKENS: new Set(),
    cfg: {},
    api: {},
    isAgyBackend: false,
    social: {},
    socialV2: {},
    getSelfNickname: () => '全局哈基米',
    getCachedSelfGroupCard: (k) => resolver.getCachedGroupMemberName(k, '469508057'),
    wechatHealth: {},
    log: () => {},
  });
  const groupNicks = sendChain.getSelfNickCandidates('qq:group:123456');
  assert.ok(groupNicks.includes('测试群小猫'), '群聊名字唤醒候选应包含群名片');
  assert.ok(groupNicks.includes('全局哈基米'), '群聊名字唤醒候选应包含 QQ 昵称');
  const privNicks = sendChain.getSelfNickCandidates('qq:private:84047590');
  assert.ok(!privNicks.includes('测试群小猫'), '私聊名字候选不应包含群名片');
});

test('Issue #246: 微信会话身份提示词不泄露 QQ 号、群名称按平台严格隔离且路由透传 sessionKey', () => {
  const snapRuntime = createSnapshotAndNoticesRuntime({
    STATE_DIR: os.tmpdir(),
    SEND_TIMEOUT_MS: 5000,
    getCfg: () => ({ wechat: { selfName: '微信小猫' } }),
    getCurrentMode: () => 'reserved2',
    getSocialV2: () => ({ conversations: new Map() }),
    getSelfUserId: () => '469508057',
    getSelfDisplayName: () => '全局QQ昵称',
    getWechatSelfName: () => '微信小猫',
    getCachedSelfGroupCard: () => '不应混入的QQ群名片',
    getGroupNameByKey: (k) => (k === 'wechat:group:100001' ? '微信摸鱼群' : 'QQ摸鱼群'),
    parsePlatformKey,
    isGroupSessionKey,
  });

  const wxGroupIdentity = snapRuntime.selfIdentityTextV2('wechat:group:100001');
  assert.match(wxGroupIdentity, /微信摸鱼群/);
  assert.match(wxGroupIdentity, /微信小猫/);
  assert.doesNotMatch(wxGroupIdentity, /469508057/, '微信会话严禁泄露 QQ 号');
  assert.doesNotMatch(wxGroupIdentity, /QQ/i, '微信会话不应出现 QQ 文案');
  assert.doesNotMatch(wxGroupIdentity, /不应混入的QQ群名片/);

  const wxPrivIdentity = snapRuntime.selfIdentityTextV2('wechat:private:999');
  assert.match(wxPrivIdentity, /微信小猫/);
  assert.doesNotMatch(wxPrivIdentity, /微信摸鱼群/);
  assert.doesNotMatch(wxPrivIdentity, /469508057/);

  const bridgeSrc = fs.readFileSync(path.join(process.cwd(), 'src/bridge.js'), 'utf8');
  assert.match(bridgeSrc, /let getCachedGroupMemberNameRef = null;/, '应避免 TDZ 引用 getCachedGroupMemberName');
  assert.match(bridgeSrc, /gp === targetPlatform/, 'getGroupNameByKey 必须按平台严格隔离');
  assert.match(bridgeSrc, /replace\(\/\^\\\[微信\\\]\\s\*\/, ''\)/, '微信群名应剥离 [微信] 装饰前缀');

  const v2CoreSrc = fs.readFileSync(path.join(process.cwd(), 'src/routes/social-v2-core.js'), 'utf8');
  assert.match(v2CoreSrc, /ctx\.selfIdentityTextV2\(key\)/, 'qq_get_prompt 应传入 session key');

  const sessionsLiveSrc = fs.readFileSync(path.join(process.cwd(), 'src/routes/sessions-and-live.js'), 'utf8');
  assert.match(sessionsLiveSrc, /ctx\.selfIdentityTextV2\(targetKey\)/, '实时围观插话应传入 targetKey');
});

test('Issue #253: QQ 空间说说 postImageMode 配置归一化与图库按文案动态轮换', async () => {
  assert.equal(DEFAULT_QZONE_CONFIG.postImageMode, 'dynamic');
  assert.equal(normalizeQzoneConfig({ postImageMode: 'gallery' }).postImageMode, 'gallery');
  assert.equal(normalizeQzoneConfig({ postImageMode: 'selfie' }).postImageMode, 'selfie');
  assert.equal(normalizeQzoneConfig({ linkStudioSelfie: false }).postImageMode, 'none');
  assert.equal(normalizeQzoneConfig({ postImageMode: 'invalid' }).postImageMode, 'dynamic');

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'hakimi-qzone-dyn-'));
  const stateDir = path.join(tmpRoot, 'state');
  const refDir = path.join(stateDir, 'ref-images');
  fs.mkdirSync(refDir, { recursive: true });
  const coffeeImg = path.join(refDir, 'coffee.png');
  const beachImg = path.join(refDir, 'beach.png');
  fs.writeFileSync(coffeeImg, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
  fs.writeFileSync(beachImg, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));

  try {
    const rt = createCompanionAndSlowRuntime({
      ROOT: tmpRoot,
      CODE_ROOT: tmpRoot,
      STATE_DIR: stateDir,
      getCfg: () => ({ qzone: { enabled: true, postImageMode: 'gallery' } }),
      getApi: () => ({}),
      getBot: () => null,
      getIsAgyBackend: () => false,
      getDshReady: () => false,
      getCurrentMode: () => 'reserved2',
      getSocialV2: () => ({ paused: false }),
      getSelfDisplayName: () => '哈基米',
      getSelfUserId: () => '469508057',
      getSemanticAux: () => null,
      getFetchMediaData: () => null,
      proxyAwareFetch: fetch,
      genericWakeCounter: { count: 0 },
      genericChannelLocks: new Map(),
      pendingNcmEventByKey: new Map(),
      learnerSessions: new Map(),
      learnerCollectors: new Map(),
      waitLearnerTurn: async () => {},
      ensureChatModel: async () => {},
      currentRoleHintV2: () => '',
      sharedMemory: null,
      refImageStore: {
        list: () => [
          { id: 'img-coffee', name: '下午茶咖啡', tags: ['咖啡', '下午茶'], filePath: coffeeImg },
          { id: 'img-beach', name: '海边日落', tags: ['海边', '日落'], filePath: beachImg },
        ],
        resolveFilePath: (id) => (id === 'img-coffee' ? coffeeImg : beachImg),
      },
      runtimeDb: null,
      slowWorkerPool: null,
      sqliteMemory: null,
      readRoleState: () => ({}),
      readRoleContent: () => '',
      readJsonSafe: () => ({}),
      atomicWriteJson: () => {},
      convKey: (k, id) => `qq:${k}:${id}`,
      canonicalV2Key: (k) => k,
      isSessionAllowedInCurrentMode: () => true,
      ensureWakeableV2: async () => {},
      getSocialV2State: () => ({}),
      saveSocialV2State: () => {},
      sendWakePromptV2: async () => {},
      isSilentMarker: () => false,
      hasKnownTokenFragment: () => false,
      rememberProtectedCredential: () => {},
      resolveSelfAvatarPath: () => coffeeImg,
      redactKnownTokensOnly: (t) => t,
      appendActivity: () => {},
      log: () => {},
    });
    rt.stopQzoneAutoScheduler?.();
    rt.agyDailySchedule?.stopAutoScheduler?.();
    rt.autoHealWatchdog?.stop?.();

    const imgs1 = await rt.resolveDynamicQzoneImages({
      qCfg: { postImageMode: 'gallery' },
      content: '今天去海边看日落啦，海风吹着太舒服了',
    });
    assert.deepEqual(imgs1, [beachImg], '海边日落文案应优先匹配海边日落配图而非固定默认图');

    const imgs2 = await rt.resolveDynamicQzoneImages({
      qCfg: { postImageMode: 'gallery' },
      content: '泡了一杯冰美式咖啡配下午茶',
    });
    assert.deepEqual(imgs2, [coffeeImg], '咖啡文案应匹配下午茶咖啡配图');

    const imgsNone = await rt.resolveDynamicQzoneImages({
      qCfg: { postImageMode: 'none' },
      content: '纯文字说说',
    });
    assert.deepEqual(imgsNone, [], 'postImageMode=none 时不配图');
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});
