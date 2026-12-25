import assert from 'node:assert/strict';
import {
  downgradeQqFacesForPlain,
  parseQqFaceSegments,
} from '../src/qq-faces.js';

// 1. Explicit syntax remains 100% compatible (Chinese/ASCII colon, ID, alias, single-char name)
{
  const res = parseQqFaceSegments('你好[表情:斜眼笑][face:179][表情：睡][表情:狗头]');
  assert.equal(res.hasFace, true);
  assert.equal(res.faceCount, 4);
  assert.equal(res.invalidCount, 0);
  assert.deepEqual(res.segments, [
    { type: 'text', data: { text: '你好' } },
    { type: 'face', data: { id: '178' } },
    { type: 'face', data: { id: '179' } },
    { type: 'face', data: { id: '8' } },
    { type: 'face', data: { id: '179' } },
  ]);
}

// 2. Bare official face names (len >= 2, case-insensitive) convert to QQ native faces
{
  const res = parseQqFaceSegments('确实[斜眼笑]不亏[DOGE][捂脸]');
  assert.equal(res.hasFace, true);
  assert.equal(res.faceCount, 3);
  assert.equal(res.invalidCount, 0);
  assert.deepEqual(res.segments, [
    { type: 'text', data: { text: '确实' } },
    { type: 'face', data: { id: '178' } },
    { type: 'text', data: { text: '不亏' } },
    { type: 'face', data: { id: '179' } },
    { type: 'face', data: { id: '264' } },
  ]);
  assert.equal(res.plainText, '确实😏不亏🐶🤦');
}

// 3. Mixed explicit + bare tags share maxPerBubble limit & downgrade overflow
{
  const res = parseQqFaceSegments('[斜眼笑][表情:捂脸][doge]', { maxPerBubble: 2 });
  assert.equal(res.faceCount, 2);
  assert.equal(res.downgradedCount, 1);
  assert.deepEqual(res.segments, [
    { type: 'face', data: { id: '178' } },
    { type: 'face', data: { id: '264' } },
    { type: 'text', data: { text: '🐶' } },
  ]);
}

// 4. Non-whitelist bare brackets are preserved verbatim (zero false positives)
{
  const raw = '[图片] [动画表情] [CQ:face,id=178] [178] [1] [睡] [色] [好的] [分析] [ 斜眼笑 ] [未知标签]';
  const res = parseQqFaceSegments(raw);
  assert.equal(res.hasFace, false);
  assert.equal(res.faceCount, 0);
  assert.equal(res.invalidCount, 0);
  assert.equal(res.plainText, raw);
  assert.deepEqual(res.segments, [{ type: 'text', data: { text: raw } }]);
}

// 5. Invalid explicit tag still increments invalidCount and is stripped
{
  const res = parseQqFaceSegments('测试[表情:不存在的表情][图片][斜眼笑]');
  assert.equal(res.faceCount, 1);
  assert.equal(res.invalidCount, 1);
  assert.deepEqual(res.segments, [
    { type: 'text', data: { text: '测试[图片]' } },
    { type: 'face', data: { id: '178' } },
  ]);
}

// 6. allowBareName: false disables bare tag matching
{
  const res = parseQqFaceSegments('[斜眼笑][表情:斜眼笑]', { allowBareName: false });
  assert.equal(res.faceCount, 1);
  assert.deepEqual(res.segments, [
    { type: 'text', data: { text: '[斜眼笑]' } },
    { type: 'face', data: { id: '178' } },
  ]);
}

// 7. Non-QQ plain text downgrade handles bare official names cleanly
{
  assert.equal(downgradeQqFacesForPlain('哈哈[斜眼笑][图片]', 'emoji'), '哈哈😏[图片]');
  assert.equal(downgradeQqFacesForPlain('哈哈[斜眼笑][图片]', 'strip'), '哈哈[图片]');
}

console.log('QQ_FACES_TESTS_PASSED');
