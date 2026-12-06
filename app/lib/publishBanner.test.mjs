import test from 'node:test';
import assert from 'node:assert/strict';

import { publishBannerText, publishBannerErrors } from './publishBanner.mjs';

test('explains skipped members so "已發送 0" is not a dead end', () => {
  assert.equal(
    publishBannerText({ sent: 0, failed: 0, skipped: 7, total: 7 }),
    '已發送 0 人，7 人無新異動或無安排（不會收到通知）',
  );
});

test('mentions failures after the skipped count', () => {
  assert.equal(
    publishBannerText({ sent: 3, failed: 1, skipped: 2, total: 6 }),
    '已發送 3 人，2 人無新異動或無安排（不會收到通知），1 人失敗',
  );
});

test('a clean publish with no skipped members stays short', () => {
  assert.equal(
    publishBannerText({ sent: 4, failed: 0, skipped: 0, total: 4 }),
    '已發送 4 人',
  );
});

test('no LINE-linked members at all', () => {
  assert.equal(
    publishBannerText({ sent: 0, failed: 0, skipped: 0, total: 0 }),
    '沒有任何成員連結 LINE，無人可通知',
  );
});

test('a request error is shown verbatim', () => {
  assert.equal(publishBannerText({ error: '缺少 LINE_CHANNEL_ACCESS_TOKEN' }), '發送失敗：缺少 LINE_CHANNEL_ACCESS_TOKEN');
});

test('nothing to show without a result', () => {
  assert.equal(publishBannerText(null), '');
});

test('errors are listed one per line and blanks are dropped', () => {
  assert.deepEqual(publishBannerErrors({ errors: ['王小明: timeout', '', '陳大文: 429'] }), ['王小明: timeout', '陳大文: 429']);
  assert.deepEqual(publishBannerErrors({ sent: 1 }), []);
  assert.deepEqual(publishBannerErrors(null), []);
});
