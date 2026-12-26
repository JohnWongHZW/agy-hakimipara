import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  DEFAULT_REPEAT_CHAIN_CONFIG,
  createRepeatChainTracker,
  normalizeRepeatChainConfig,
} from '../src/group-enhancements.js';
import { createWhaleWeChatAdapter } from '../src/whale-wechat-adapter.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

async function postWebhook(adapter, body, token = 'test-token-123456') {
  const req = {
    method: 'POST',
    url: '/webhook/wechat',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${token}`,
    },
    socket: { remoteAddress: '127.0.0.1' },
  };
  let status = 0;
  let payload = {};
  const res = {
    writableEnded: false,
    headersSent: false,
    writeHead(code) {
      status = code;
      this.headersSent = true;
    },
    end(chunk = '') {
      if (chunk) {
        try { payload = JSON.parse(String(chunk)); } catch {}
      }
      this.writableEnded = true;
    },
  };

  const urlObj = new URL('http://127.0.0.1/webhook/wechat');
  await adapter.handleHttpRequest(req, res, urlObj, {
    readBody: async () => body,
    sendJson: (data, code = 200) => {
      status = code;
      payload = data;
    },
    isLoopback: true,
  });
  return { status, payload };
}

function test(name, fn) {
  return Promise.resolve()
    .then(fn)
    .then(() => {
      console.log(`PASS: ${name}`);
    })
    .catch((err) => {
      console.error(`FAIL: ${name}`);
      console.error(err);
      process.exitCode = 1;
    });
}

async function main() {
  await test('normalizeRepeatChainConfig defaults allowInAtOnly=false and preserves true', () => {
    assert.equal(DEFAULT_REPEAT_CHAIN_CONFIG.allowInAtOnly, false);
    assert.equal(normalizeRepeatChainConfig({}).allowInAtOnly, false);
    assert.equal(normalizeRepeatChainConfig({ allowInAtOnly: false }).allowInAtOnly, false);
    assert.equal(normalizeRepeatChainConfig({ allowInAtOnly: 'true' }).allowInAtOnly, false);
    assert.equal(normalizeRepeatChainConfig({ allowInAtOnly: true }).allowInAtOnly, true);
  });

  await test('Whale WeChat groupRequireAt blocks repeatChain by default, triggers when allowInAtOnly=true', async () => {
    const tmpDir = makeTempDir('whale-repeat-chain-');
    try {
      const cfg = {
        wechat: {
          selfName: '测试猫',
          whaleWebhook: {
            enabled: true,
            inboundToken: 'test-token-123456',
            groupRequireAt: true,
            freeChatChance: 0,
            bypassWhitelist: true,
          },
        },
        socialV2: {
          repeatChain: {
            enabled: true,
            threshold: 3,
            minDistinctUsers: 2,
            cooldownMs: 60000,
            maxChars: 40,
            allowInAtOnly: false,
          },
        },
      };

      const repeatChain = createRepeatChainTracker();
      const adapter = createWhaleWeChatAdapter({
        stateDir: tmpDir,
        getCfg: () => cfg,
        getCurrentMode: () => 'reserved2',
        getDshReady: () => true,
        repeatChain,
        allowed: () => true,
      });

      const sendGroupMsg = (msgId, senderId, senderName, content) => postWebhook(adapter, {
        msg_id: msgId,
        is_group: true,
        chat_id: 'group_alpha@chatroom',
        chat_name: '测试群',
        sender_id: senderId,
        sender_name: senderName,
        text: content,
      });

      // 1) Default allowInAtOnly=false with groupRequireAt=true -> all 3 ignored
      const r1 = await sendGroupMsg('m1', 'wxid_u1', '甲', '收到收到');
      const r2 = await sendGroupMsg('m2', 'wxid_u2', '乙', '收到收到');
      const r3 = await sendGroupMsg('m3', 'wxid_u3', '丙', '收到收到');
      assert.equal(r1.status, 200, JSON.stringify(r1));
      assert.equal(r1.payload.action, 'ignore');
      assert.equal(r1.payload.reason, 'group_require_at');
      assert.equal(r2.payload.action, 'ignore');
      assert.equal(r3.payload.action, 'ignore');

      // 2) Turn on allowInAtOnly=true -> 3rd message triggers 0-token repeat_chain
      cfg.socialV2.repeatChain.allowInAtOnly = true;
      const r4 = await sendGroupMsg('m4', 'wxid_u1', '甲', '确实如此');
      const r5 = await sendGroupMsg('m5', 'wxid_u2', '乙', '确实如此');
      const r6 = await sendGroupMsg('m6', 'wxid_u3', '丙', '确实如此');
      assert.equal(r4.payload.action, 'ignore');
      assert.equal(r5.payload.action, 'ignore');
      assert.equal(r6.payload.action, 'reply');
      assert.equal(r6.payload.reply, '确实如此');
      assert.deepEqual(r6.payload.bubbles, ['确实如此']);
      assert.equal(r6.payload.commandType, 'repeat_chain');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  await test('Whale WeChat group with groupRequireAt=false respects session at_only override and allowInAtOnly', async () => {
    const tmpDir = makeTempDir('whale-repeat-atonly-');
    try {
      const cfg = {
        wechat: {
          selfName: '测试猫',
          whaleWebhook: {
            enabled: true,
            inboundToken: 'test-token-123456',
            groupRequireAt: false,
            freeChatChance: 0,
            bypassWhitelist: true,
          },
        },
        socialV2: {
          repeatChain: {
            enabled: true,
            threshold: 2,
            minDistinctUsers: 2,
            cooldownMs: 60000,
            maxChars: 40,
            allowInAtOnly: false,
          },
        },
      };

      const repeatChain = createRepeatChainTracker();
      const adapter = createWhaleWeChatAdapter({
        stateDir: tmpDir,
        getCfg: () => cfg,
        getCurrentMode: () => 'reserved2',
        getDshReady: () => true,
        repeatChain,
        resolveSessionWakeOverride: () => ({ preset: 'at_only' }),
        silenceJudge: { evaluate: () => ({ blocked: true, reason: 'mock_silent' }) },
        allowed: () => true,
      });

      const sendGroupMsg = (msgId, senderId, senderName, content) => postWebhook(adapter, {
        msg_id: msgId,
        is_group: true,
        chat_id: 'group_beta@chatroom',
        chat_name: '测试群2',
        sender_id: senderId,
        sender_name: senderName,
        text: content,
      });

      // Blocked by session at_only when allowInAtOnly=false
      const a1 = await sendGroupMsg('b1', 'wxid_a', '甲', '太强了');
      const a2 = await sendGroupMsg('b2', 'wxid_b', '乙', '太强了');
      assert.equal(a1.payload.action, 'ignore');
      assert.equal(a2.payload.action, 'ignore');

      // Allowed when allowInAtOnly=true
      cfg.socialV2.repeatChain.allowInAtOnly = true;
      const a3 = await sendGroupMsg('b3', 'wxid_a', '甲', '太强了');
      const a4 = await sendGroupMsg('b4', 'wxid_b', '乙', '太强了');
      assert.equal(a3.payload.action, 'ignore');
      assert.equal(a4.payload.action, 'reply');
      assert.equal(a4.payload.reply, '太强了');
      assert.equal(a4.payload.commandType, 'repeat_chain');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  await test('QQ handler and Console UI expose allowInAtOnly wiring', () => {
    const handlerSrc = fs.readFileSync(path.join(ROOT, 'src/bridge/incoming-command-and-chat-handler.js'), 'utf8');
    assert.match(handlerSrc, /\(!isAtOnlyGroup\s*\|\|\s*cfg\.socialV2\?\.repeatChain\?\.allowInAtOnly === true\)/);

    const htmlSrc = fs.readFileSync(path.join(ROOT, 'public/partials/07-social-engine.html'), 'utf8');
    assert.ok(htmlSrc.includes('id="v2RepeatChainAllowInAtOnly"'));

    const v2Src = fs.readFileSync(path.join(ROOT, 'public/views/social-v2.js'), 'utf8');
    assert.ok(v2Src.includes("'v2RepeatChainAllowInAtOnly'"));
    assert.ok(v2Src.includes('rcAllowAtOnlyEl'));
    assert.ok(v2Src.includes('allowInAtOnly:'));

    const groupJsSrc = fs.readFileSync(path.join(ROOT, 'public/views/social-v2-proactive-and-groups.js'), 'utf8');
    assert.ok(groupJsSrc.includes("'v2RepeatChainAllowInAtOnly'"));
    assert.ok(groupJsSrc.includes('allowInAtOnly'));
  });
}

main();
