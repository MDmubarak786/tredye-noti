'use strict';

const test = require('node:test');
const assert = require('node:assert');
const { QUIET_SEC, sessionOpenMs, tradeAgeSec } = require('../src/engine/feed-health');

// 14 Dec 2026 in IST
const ist = (h, m, s = 0) => Date.UTC(2026, 11, 14, h, m, s) - 5.5 * 3600 * 1000;

test('sessionOpenMs is 09:15 IST of the same IST day', () => {
  assert.strictEqual(sessionOpenMs(ist(13, 31)), ist(9, 15));
  assert.strictEqual(sessionOpenMs(ist(0, 5)), ist(9, 15)); // just after IST midnight, still that day
});

test('tradeAgeSec counts seconds since the last trade while open', () => {
  assert.strictEqual(tradeAgeSec(ist(13, 30, 0), ist(13, 31, 30), true), 90);
  assert.strictEqual(tradeAgeSec(ist(13, 28, 0), ist(13, 31, 0), true) >= QUIET_SEC, true);
});

test('the previous session never reads as a gap at the open', () => {
  const yClose = ist(15, 29) - 86400000;
  assert.strictEqual(tradeAgeSec(yClose, ist(9, 15, 20), true), 20);
});

test('null while closed or without a trade time; never negative', () => {
  assert.strictEqual(tradeAgeSec(ist(13, 30), ist(16, 0), false), null);
  assert.strictEqual(tradeAgeSec(null, ist(13, 30), true), null);
  assert.strictEqual(tradeAgeSec(0, ist(13, 30), true), null);
  // exchange clock a little ahead of ours
  assert.strictEqual(tradeAgeSec(ist(13, 30, 2), ist(13, 30, 0), true), 0);
});
