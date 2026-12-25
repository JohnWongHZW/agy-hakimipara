import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

import { createConfigAndTokenGuard, formatOwnerLabel } from '../src/bridge/config-and-token-guard.js';
import { createAgyDailySchedule } from '../src/agy-daily-schedule.js';
import { detectModelRefusalOutput, isDefaultInternalSummaryOutput } from '../src/v2-hybrid-speedup.js';
import {
  DEFAULT_SMART_CHIME_CONFIG,
  evaluateGroupRhythmGuardrails,
  evaluateGroupSmartChime,
  normalizeSmartChimeConfig,
  observeSmartChimeIncoming,
  recordSmartChimeReply,
} from '../src/group-enhancements.js';

test('Issue #275: loadConfig 正确透传 agy.autoCleanupArchivedHours（0/正数/非法值边界）', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hakimi-275-'));
  const file = path.join(root, 'config.json');
  try {
    const loadWith = (val) => {
      fs.writeFileSync(file, JSON.stringify(val === undefined ? {} : { agy: { autoCleanupArchivedHours: val } }), 'utf8');
      return createConfigAndTokenGuard({
        ROOT: root,
        CONFIG_PATH: file,
        log() {},
        safeResolveAgyBinary: () => '',
        setRoleInjectMaxChars() {},
      }).loadConfig().agy.autoCleanupArchivedHours;
    };
    assert.equal(loadWith(undefined), 0);
    assert.equal(loadWith(0), 0);
    assert.equal(loadWith(-5), 0);
    assert.equal(loadWith('bad'), 0);
    assert.equal(loadWith(8), 8);
    assert.equal(loadWith(720), 720);
    assert.equal(loadWith(99999), 8760);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('Issue #278: formatOwnerLabel 支持自定义 ownerTitle / subAdminTitle 并默认向后兼容', () => {
  assert.equal(formatOwnerLabel({ ownerQQ: '10001' }, { key: 'qq:group:1', userId: '10001', isOwner: true }), '管理员（ownerQQ 10001）');
  assert.equal(formatOwnerLabel({ ownerQQ: '10001' }, { key: 'qq:group:1', userId: '20002', isOwner: true }), '副管理员（adminQQ 20002）');
  assert.equal(formatOwnerLabel({ ownerQQ: '10001', ownerTitle: '主人\n' }, { key: 'qq:group:1', userId: '10001', isOwner: true }), '主人（ownerQQ 10001）');
  assert.equal(formatOwnerLabel({ ownerQQ: '10001', ownerTitle: '哥哥' }, { key: 'wechat:private:8001', userId: '8001', isOwner: true }), '哥哥（微信 8001）');
  assert.equal(formatOwnerLabel({ ownerQQ: '10001', subAdminTitle: '管家' }, { key: 'qq:group:1', userId: '20002', isOwner: true }), '管家（adminQQ 20002）');
  assert.equal(formatOwnerLabel({ ownerQQ: '10001', ownerTitle: '主人' }, { key: 'qq:group:1', userId: '30003', isOwner: false }), '');
});

test('Issue #279: AGY 每日日程 LLM 超时默认放宽至 75s 且支持 llmTimeoutMs 配置与失败原因回传', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hakimi-279-'));
  try {
    let capturedTimeout = 0;
    const store = createAgyDailySchedule({
      rootDir: dir,
      stateDir: dir,
      log() {},
      chatJsonFn: async (opts) => {
        capturedTimeout = opts.timeoutMs;
        throw new Error('upstream timeout simulated');
      },
    });
    const day = await store.generateDay({
      dateStr: '2026-12-26',
      force: true,
    });
    assert.equal(capturedTimeout, 75_000, '默认 LLM 日程生成超时应放宽至 75s');
    assert.equal(day.source, 'local');
    assert.match(String(day.llmFallbackReason || ''), /upstream timeout simulated/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Issue #274: detectModelRefusalOutput 精准拦截中英文上游拒答模板且绝不误杀正常口语', () => {
  assert.ok(detectModelRefusalOutput('I cannot fulfill this request due to safety policies.'));
  assert.ok(detectModelRefusalOutput('As an AI language model, I cannot assist with that.'));
  assert.ok(detectModelRefusalOutput('我无法满足此请求。根据我的安全准则，我不能提供该内容。'));
  assert.ok(detectModelRefusalOutput('PROHIBITED_CONTENT'));
  assert.equal(isDefaultInternalSummaryOutput('As an AI language model, I cannot fulfill this request.'), true);

  // 正常角色口语绝不误杀
  assert.equal(detectModelRefusalOutput('我不能去吃了，刚点完外卖'), null);
  assert.equal(detectModelRefusalOutput('哼我才不帮你写作业呢'), null);
  assert.equal(detectModelRefusalOutput('我无法理解你的脑回路哈哈'), null);
  assert.equal(isDefaultInternalSummaryOutput('我不能去吃了，刚点完外卖'), false);
});

test('Issue #271 & #273: noOwnerBrakeWindowSec 滑动窗口自动衰减恢复，以及 SmartChime 发言后余温窗口 Follow-up Boost', () => {
  const now = Date.UTC(2026, 11, 25, 6, 0, 0); // 北京时间 14:00，非夜间静默
  const cfg = normalizeSmartChimeConfig({
    ...DEFAULT_SMART_CHIME_CONFIG,
    chimeProbability: 0.12,
    chimeCooldownSec: 30,
    topicRelevanceThreshold: 0.35,
    noOwnerStreakBrake: 3,
    noOwnerBrakeWindowSec: 600,
    followUpWindowSec: 180,
    followUpCooldownSec: 4,
    followUpBoostProb: 0.75,
  });

  // 1) #271: 窗口内连续 3 次无主人回复触发 no_owner_brake；超过 600s 自动恢复；主人发言立刻清零
  const st = {};
  recordSmartChimeReply(st, { now: now - 120_000 });
  recordSmartChimeReply(st, { now: now - 60_000 });
  recordSmartChimeReply(st, { now: now - 10_000 });
  assert.equal(evaluateGroupRhythmGuardrails({ st, config: cfg, isOwner: false, now }).blockedReason, 'no_owner_brake');
  assert.equal(evaluateGroupRhythmGuardrails({ st, config: cfg, isOwner: false, now: now + 601_000 }).allowed, true, '超过 noOwnerBrakeWindowSec 后应自动恢复');
  observeSmartChimeIncoming(st, { isOwner: true, now });
  assert.equal(evaluateGroupRhythmGuardrails({ st, config: cfg, isOwner: false, now }).allowed, true);

  // 2) #273: 刚发言 10s 后群友短句接茬，余温期缩短冷却至 4s、抬高概率至 0.75 且放宽短句门槛
  const st2 = { smartChimeLastAt: now - 10_000 };
  const recentWithSelf = [
    { isSelf: true, sender: '我', text: '今天这天气适合喝奶茶', time: now - 10_000 },
    { isSelf: false, sender: '群友A', text: '我也想去买一杯奶茶', time: now - 2_000 },
  ];
  const resFollow = evaluateGroupSmartChime({
    st: st2,
    config: cfg,
    isOwner: false,
    plainContent: '真的假的我也想去',
    recentMessages: recentWithSelf,
    now,
    rng: () => 0.5, // 0.5 > 常规 0.12，但 < 余温 0.75
  });
  assert.equal(resFollow.allowed, true);
  assert.equal(resFollow.reason, 'follow_up_boost');
  assert.equal(resFollow.followUpActive, true);

  // 3) chimeProbability = 0 时尊重关闭语义，不触发余温加成
  const resZero = evaluateGroupSmartChime({
    st: { smartChimeLastAt: now - 10_000 },
    config: { ...cfg, chimeProbability: 0 },
    isOwner: false,
    plainContent: '真的假的我也想去',
    recentMessages: recentWithSelf,
    now,
    rng: () => 0.01,
  });
  assert.equal(resZero.allowed, false);
  assert.equal(resZero.blockedReason, 'zero_probability');
});

test('Issue #272: guard-hook.mjs 默认拒绝外部 MCP，配置 security.allowedExternalMcpServers 后精确放行调用与 schema 读取', () => {
  const tmpData = fs.mkdtempSync(path.join(os.tmpdir(), 'hakimi-272-data-'));
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'hakimi-272-home-'));
  const guardPath = path.join(process.cwd(), 'cat-workspace/.agents/plugins/qq-cat-runtime/guard-hook.mjs');
  const schemaFile = path.join(tmpHome, '.gemini', 'antigravity', 'mcp', 'story-mcp', 'search_story.json');
  fs.mkdirSync(path.dirname(schemaFile), { recursive: true });
  fs.writeFileSync(schemaFile, '{"name":"search_story"}', 'utf8');
  const runHook = (toolCall) => {
    const out = execFileSync(process.execPath, [guardPath], {
      input: JSON.stringify({ conversationId: 'conv-group-test', cwd: path.join(process.cwd(), 'cat-workspace'), toolCall }),
      env: { ...process.env, QQ_CAT_DATA_DIR: tmpData, USERPROFILE: tmpHome, HOME: tmpHome },
      encoding: 'utf8',
    });
    return JSON.parse(out.trim());
  };
  try {
    // 默认 fail-closed：未配置白名单时拒绝 story-mcp 调用与 schema 读取
    fs.writeFileSync(path.join(tmpData, 'config.json'), JSON.stringify({}), 'utf8');
    const denyCall = runHook({ name: 'call_mcp_tool', args: { ServerName: 'story-mcp', ToolName: 'search_story', Arguments: {} } });
    assert.equal(denyCall.decision, 'deny');
    const denySchema = runHook({ name: 'read_file', args: { Path: schemaFile } });
    assert.equal(denySchema.decision, 'deny');

    // 配置 security.allowedExternalMcpServers: ['story-mcp'] 后全部精确放行，未列出的其他外部 MCP 仍拒绝
    fs.writeFileSync(path.join(tmpData, 'config.json'), JSON.stringify({ security: { allowedExternalMcpServers: ['story-mcp'] } }), 'utf8');
    const allowCall = runHook({ name: 'call_mcp_tool', args: { ServerName: 'story-mcp', ToolName: 'search_story', Arguments: {} } });
    assert.equal(allowCall.decision, 'allow');
    const allowDirect = runHook({ name: 'mcp_story-mcp_search_story', args: {} });
    assert.equal(allowDirect.decision, 'allow');
    const allowSchema = runHook({ name: 'read_file', args: { Path: schemaFile } });
    assert.equal(allowSchema.decision, 'allow');
    const stillDenyOther = runHook({ name: 'call_mcp_tool', args: { ServerName: 'evil-mcp', ToolName: 'exec', Arguments: {} } });
    assert.equal(stillDenyOther.decision, 'deny');
  } finally {
    fs.rmSync(tmpData, { recursive: true, force: true });
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});
