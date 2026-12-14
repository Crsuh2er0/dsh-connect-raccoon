import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  EFFORT_PROBE_TTL_MS,
  fingerprintOf,
  isFresh,
  isDecisive,
  lookup,
  mayOverwrite,
  readProbeCache,
  writeProbeCache,
  type EffortProbeRecord,
} from '../src/protocol/effort-store.ts';
import type { EffortProbeResult } from '../src/protocol/effort.ts';

const NOW = 1_760_000_000_000;

/** 造一条缓存记录。 */
function record(patch: Partial<EffortProbeRecord> & { accountId: string; fingerprint: string; result: EffortProbeResult }): EffortProbeRecord {
  return { atMs: NOW, ...patch };
}

test('fingerprintOf：能力字段稳定，纯展示字段变化不影响指纹', () => {
  const a = fingerprintOf({ id: 'glm-5-3', vision: true, contextWindow: 1000000, maxTokens: 100000 });
  const b = fingerprintOf({ id: 'glm-5-3', vision: true, contextWindow: 1000000, maxTokens: 100000 });
  assert.equal(a, b, '相同能力字段的指纹必须一致');

  const byId = fingerprintOf({ id: 'glm-5-3-flash', vision: true, contextWindow: 1000000, maxTokens: 100000 });
  assert.notEqual(a, byId, 'id 不同则指纹不同');

  const byVision = fingerprintOf({ id: 'glm-5-3', vision: false, contextWindow: 1000000, maxTokens: 100000 });
  assert.notEqual(a, byVision, '能力标签变化则指纹变化（旧探测作废重测）');

  const byWindow = fingerprintOf({ id: 'glm-5-3', vision: true, contextWindow: 200000, maxTokens: 100000 });
  assert.notEqual(a, byWindow, '上下文窗口变化则指纹变化');
});

test('isDecisive：只有 validating / non-validating 是确定性结论', () => {
  assert.equal(isDecisive('validating'), true);
  assert.equal(isDecisive('non-validating'), true);
  assert.equal(isDecisive('unknown'), false);
});

test('mayOverwrite：unknown 不得覆盖确定性记录', () => {
  const decisive = record({
    accountId: 'acc1',
    fingerprint: 'fp1',
    result: { validation: 'validating', efforts: ['low'] },
  });
  const unknown = record({
    accountId: 'acc1',
    fingerprint: 'fp1',
    result: { validation: 'unknown', efforts: [] },
  });
  assert.equal(mayOverwrite(decisive, unknown), false, '暂态 unknown 不得覆盖确定性结论');

  // 反过来：确定性结论覆盖暂态 unknown（把抖动留下的痕迹冲掉）。
  assert.equal(mayOverwrite(unknown, decisive), true, '确定性结论可以覆盖暂态 unknown');

  // 没有旧记录时，任何结论都可写。
  assert.equal(mayOverwrite(undefined, unknown), true);

  // 同为 unknown：后写覆盖（保持最新时间戳）。
  assert.equal(mayOverwrite(unknown, unknown), true);
});

test('isFresh：14 天内有效，到期作废', () => {
  const fresh = record({ accountId: 'acc1', fingerprint: 'fp1', result: { validation: 'validating', efforts: ['low'] } });
  assert.equal(isFresh(fresh, NOW), true);
  assert.equal(isFresh(fresh, NOW + EFFORT_PROBE_TTL_MS), true, '恰好到有效期边界仍算新鲜');
  assert.equal(isFresh(fresh, NOW + EFFORT_PROBE_TTL_MS + 1), false, '超过有效期作废');
});

test('lookup：按账号+指纹命中且新鲜', () => {
  const records = [
    record({ accountId: 'acc1', fingerprint: 'fp1', result: { validation: 'validating', efforts: ['low'] } }),
    record({ accountId: 'acc2', fingerprint: 'fp1', result: { validation: 'non-validating', efforts: [] } }),
    record({
      accountId: 'acc1',
      fingerprint: 'fp2',
      result: { validation: 'validating', efforts: ['high'] },
      atMs: NOW - EFFORT_PROBE_TTL_MS - 1,
    }),
  ];
  const hit = lookup(records, 'acc1', 'fp1', NOW);
  assert.ok(hit !== undefined, '账号与指纹都对且新鲜的应命中');
  assert.deepEqual(hit?.result.efforts, ['low']);

  assert.equal(lookup(records, 'acc2', 'fp1', NOW)?.result.validation, 'non-validating', '不同账号的记录互不串用');
  assert.equal(lookup(records, 'acc1', 'fp2', NOW), undefined, '过期记录不命中');
  assert.equal(lookup(records, 'accX', 'fp1', NOW), undefined, '账号不匹配不命中');
});

test('readProbeCache：坏 JSON / 结构不对 → 空缓存（探测可重跑）', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'raccoon-probe-'));
  const path = join(dir, 'probe.json');
  assert.deepEqual(await readProbeCache(path), [], '文件不存在时是空缓存');

  await writeFile(path, '{ not json', 'utf8');
  assert.deepEqual(await readProbeCache(path), [], '坏 JSON 当空缓存');

  await writeFile(path, JSON.stringify({ schemaVersion: 1 }), 'utf8');
  assert.deepEqual(await readProbeCache(path), [], '缺 records 字段当空缓存');

  await writeFile(path, JSON.stringify({ schemaVersion: 1, records: [{ junk: true }] }), 'utf8');
  assert.deepEqual(await readProbeCache(path), [], '记录结构不对被过滤');
});

test('writeProbeCache：写盘、同键覆盖、unknown 不覆盖 decisive', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'raccoon-probe-'));
  const path = join(dir, 'probe.json');

  const decisive = record({
    accountId: 'acc1',
    fingerprint: 'fp1',
    result: { validation: 'validating', efforts: ['low', 'high'] },
  });
  let records = await writeProbeCache([], decisive, path);
  assert.deepEqual(records, [decisive]);

  const cached = JSON.parse(await readFile(path, 'utf8')) as { records: EffortProbeRecord[] };
  assert.equal(cached.records.length, 1, '应写入一条');

  // 同键的暂态 unknown 不得覆盖。
  const unknown = record({
    accountId: 'acc1',
    fingerprint: 'fp1',
    result: { validation: 'unknown', efforts: [] },
    atMs: NOW + 1000,
  });
  records = await writeProbeCache(records, unknown, path);
  assert.equal(records.length, 1, 'unknown 不覆盖 decisive，条数不变');
  assert.equal(records[0]!.result.validation, 'validating', '保留的仍是确定性结论');

  // 同键的新确定性结论覆盖。
  const newer = record({
    accountId: 'acc1',
    fingerprint: 'fp1',
    result: { validation: 'non-validating', efforts: [] },
    atMs: NOW + 2000,
  });
  records = await writeProbeCache(records, newer, path);
  assert.equal(records.length, 1);
  assert.equal(records[0]!.result.validation, 'non-validating');

  // 回读一致。
  const back = await readProbeCache(path);
  assert.deepEqual(back, records, '回读与写入一致');
});
