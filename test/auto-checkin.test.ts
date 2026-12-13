import test from 'node:test';
import assert from 'node:assert/strict';

import { beijingDay, msUntilNextBeijingDay } from '../src/host/auto-checkin.ts';

const DAY = 86_400_000;

test('beijingDay：按北京时间切日，不是 UTC', () => {
  assert.equal(beijingDay(Date.parse('2026-12-13T15:59:59Z')), '2026-12-13');
  assert.equal(beijingDay(Date.parse('2026-12-13T16:00:00Z')), '2026-12-14');
});

test('msUntilNextBeijingDay：23:59:30 时还有 90 秒（30 秒 + 1 分钟缓冲）', () => {
  assert.equal(msUntilNextBeijingDay(Date.parse('2026-12-13T15:59:30Z')), 90_000);
});

test('msUntilNextBeijingDay：刚好零点时排到下一个零点', () => {
  assert.equal(msUntilNextBeijingDay(Date.parse('2026-12-13T16:00:00Z')), DAY + 60_000);
});

test('msUntilNextBeijingDay：结果永远在 (0, 一天 + 一分钟]', () => {
  for (let index = 0; index < 100; index += 1) {
    const delay = msUntilNextBeijingDay(Date.parse('2026-01-01T00:00:00Z') + index * 7_919_000);
    assert.ok(delay > 0 && delay <= DAY + 60_000, `越界：${delay}`);
  }
});
