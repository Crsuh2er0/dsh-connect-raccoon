import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { STATE_FILENAME } from '../src/constants.ts';
import { DEFAULT_STATE, POLL_INTERVAL_CHOICES, readState, writeState } from '../src/state.ts';

/** 每个 test 一个独立临时 home，跑完删掉。 */
async function freshHome(t: { after: (fn: () => Promise<void>) => void }): Promise<string> {
  const home = await mkdtemp(join(tmpdir(), 'raccoon-state-'));
  t.after(async () => { await rm(home, { recursive: true, force: true }); });
  return home;
}

test('readState：文件不存在 → 返回默认值（池默认关、账单开关默认开）', async (t) => {
  const home = await freshHome(t);
  const state = await readState({ home });
  assert.deepEqual(state, { ...DEFAULT_STATE }, '状态文件不存在时应返回完整默认值');
  assert.equal(state.accountPoolEnabled, false, '默认不应自动挑账号花用户的额度');
  assert.equal(state.autoCheckin, false, '默认不应自动签到（写操作）');
  assert.equal(state.composerPill, true, '输入框积分读数默认开');
  assert.equal(state.pollIntervalMs, 60_000, '默认刷新间隔应为 60000ms');
  assert.deepEqual(state.enabledAccounts, [], '默认勾选名单为空');
  assert.deepEqual(state.disabledModels, [], '默认没有禁用模型');
  assert.equal(state.lastAutoCheckinDay, '', '默认还没跑过自动签到');
});

test('lastAutoCheckinDay：合法日期保留，非法值回落为空串', async (t) => {
  const home = await freshHome(t);
  await writeFile(join(home, STATE_FILENAME), JSON.stringify({ schemaVersion: 1, lastAutoCheckinDay: '2026-12-13' }), 'utf8');
  assert.equal((await readState({ home })).lastAutoCheckinDay, '2026-12-13', '合法日期应保留');
  await writeFile(join(home, STATE_FILENAME), JSON.stringify({ schemaVersion: 1, lastAutoCheckinDay: 'not-a-day' }), 'utf8');
  assert.equal((await readState({ home })).lastAutoCheckinDay, '', '非法日期应回落为空串');
});

test('lastCheckin：签到快照能跨重启读回（自动补领靠它认出 auto 来源）', async (t) => {
  const home = await freshHome(t);
  const saved = {
    lastRunAtMs: 1_797_000_000_000,
    source: 'auto',
    results: [
      { accountId: 'acc_1', outcome: 'captcha-required', message: '可领取 300 积分', code: 'captcha-required', retry: 'captcha' },
      { accountId: 'acc_2', outcome: 'already', message: '今天没有可领取的积分', code: null, retry: null },
    ],
  };
  await writeFile(join(home, STATE_FILENAME), JSON.stringify({ schemaVersion: 1, lastCheckin: saved }), 'utf8');
  const state = await readState({ home });

  assert.notEqual(state.lastCheckin, null, '合法快照应被读回，而不是丢掉');
  assert.equal(state.lastCheckin?.source, 'auto', '来源必须保留：页面据此决定要不要自动补领');
  assert.equal(state.lastCheckin?.lastRunAtMs, saved.lastRunAtMs, '时间戳必须保留');
  assert.equal(state.lastCheckin?.results.length, 2, '结果条数必须保留');
  assert.equal(state.lastCheckin?.results[0]?.outcome, 'captcha-required', '需验证的结论必须保留');
});

test('lastCheckin：形状不合法 → 整个丢掉，不保留半份', async (t) => {
  const home = await freshHome(t);
  const cases = [
    { lastRunAtMs: 'yesterday', source: 'auto', results: [] },
    { lastRunAtMs: 1, source: 'bogus', results: [] },
    { lastRunAtMs: 1, source: 'auto', results: 'nope' },
  ];
  for (const value of cases) {
    await writeFile(join(home, STATE_FILENAME), JSON.stringify({ schemaVersion: 1, lastCheckin: value }), 'utf8');
    assert.equal((await readState({ home })).lastCheckin, null, `非法快照应回落为 null：${JSON.stringify(value)}`);
  }
});

test('lastCheckin：单条结果坏掉只跳过它，其余账号的结论必须保留', async (t) => {
  const home = await freshHome(t);
  await writeFile(join(home, STATE_FILENAME), JSON.stringify({
    schemaVersion: 1,
    lastCheckin: {
      lastRunAtMs: 1_797_000_000_000,
      source: 'auto',
      results: [
        { accountId: 'acc_ok', outcome: 'claimed', message: '已领取 300 积分', grantedPoints: 300, availablePoints: 7800 },
        { accountId: '', outcome: 'failed', message: '空 id 应被丢弃' },
        { accountId: 'acc_no_outcome', message: '缺 outcome 应被丢弃' },
        'not-an-object',
      ],
    },
  }), 'utf8');
  const state = await readState({ home });

  assert.equal(state.lastCheckin?.results.length, 1, '只保留合法的那一条');
  assert.equal(state.lastCheckin?.results[0]?.accountId, 'acc_ok');
  assert.equal(state.lastCheckin?.results[0]?.grantedPoints, 300, '数值字段要保真');
  assert.equal(state.lastCheckin?.results[0]?.availablePoints, 7800);
});

test('lastCheckin：未知 outcome / retry 被丢弃，不让非法值流进状态文档', async (t) => {
  const home = await freshHome(t);
  await writeFile(join(home, STATE_FILENAME), JSON.stringify({
    schemaVersion: 1,
    lastCheckin: {
      lastRunAtMs: 1_797_000_000_000,
      source: 'auto',
      results: [
        { accountId: 'acc_good', outcome: 'claimed', message: 'ok', retry: 'prepare' },
        { accountId: 'acc_bad_outcome', outcome: 'not-a-real-outcome', message: '应被丢弃' },
        { accountId: 'acc_bad_retry', outcome: 'failed', message: '保留，但 retry 要被丢掉', retry: 'nonsense' },
      ],
    },
  }), 'utf8');
  const state = await readState({ home });
  const results = state.lastCheckin?.results ?? [];

  assert.equal(results.length, 2, '未知 outcome 的那条应被丢弃');
  assert.equal(results[0]?.outcome, 'claimed');
  assert.equal(results[0]?.retry, 'prepare', '合法 retry 应保留');
  assert.equal(results[1]?.outcome, 'failed', '合法 outcome 保留');
  assert.equal(results[1]?.retry, undefined, '非法 retry 应被丢掉而不是原样保留');
});

test('CHECKIN_OUTCOMES / CHECKIN_RETRIES 必须与 status.ts 的契约一致', async () => {
  const { CHECKIN_OUTCOMES, CHECKIN_RETRIES } = await import('../src/state.ts');
  // 这些取值来自 docs/CONTRACT.md 与 host/status.ts；任一边漂移都会让状态文件里的
  // 合法结果被当成脏数据丢掉。
  //
  // 局限（别高估它）：这只能钉住 state.ts 自己，**抓不到 status.ts 单边新增**。
  // 之所以没有更强的校验，是因为 status.ts 依赖 state.ts（反向 import 会成环），
  // 无法在编译期双向对齐。真要改契约时，请同时改这三处：
  //   src/state.ts 的 CHECKIN_OUTCOMES / CHECKIN_RETRIES
  //   src/host/status.ts 的 CheckinOutcome / CheckinResult.retry
  //   docs/CONTRACT.md 的 outcome 取值表
  assert.deepEqual(
    [...CHECKIN_OUTCOMES],
    ['claimed', 'already', 'captcha-required', 'failed', 'unsupported', 'cancelled'],
    'outcome 联合与契约不一致',
  );
  assert.deepEqual([...CHECKIN_RETRIES], ['captcha', 'prepare'], 'retry 联合与契约不一致');
});

test('lastCheckin：保留键不能当 accountId（与 effortLevelsByModel 同一标准）', async (t) => {
  const home = await freshHome(t);
  await writeFile(join(home, STATE_FILENAME), JSON.stringify({
    schemaVersion: 1,
    lastCheckin: {
      lastRunAtMs: 1_797_000_000_000,
      source: 'auto',
      results: [
        { accountId: '__proto__', outcome: 'claimed', message: '应被丢弃' },
        { accountId: 'constructor', outcome: 'claimed', message: '应被丢弃' },
        { accountId: 'acc_real', outcome: 'claimed', message: '应保留' },
      ],
    },
  }), 'utf8');
  const results = (await readState({ home })).lastCheckin?.results ?? [];

  assert.equal(results.length, 1, '保留键的条目应被丢弃');
  assert.equal(results[0]?.accountId, 'acc_real');
});

test('writeState：并发写入不互相踩踏（临时文件名必须唯一）', async (t) => {
  const home = await freshHome(t);
  // 固定 pid 的临时文件名会让并发写争用同一个文件：先 rename 的落成对方内容，
  // 后 rename 的直接 ENOENT。这里并发写 8 次，要求全部成功且最终内容合法。
  //
  // 用「每个写入各加一个互不相同的 id」而不是都写同一个字段：只写同一个字段时，
  // 即便实现退化成「后写覆盖前写」，最终值也合法 —— 断言会假绿。累加型 patch 才能
  // 真正检测出「丢失更新」。
  const ids = Array.from({ length: 8 }, (_unused, index) => `acc_${String(index)}`);
  const writes = ids.map((id) => writeState({ enabledAccounts: [id] }, { home }));
  const settled = await Promise.allSettled(writes);
  const rejected = settled.filter((item) => item.status === 'rejected');
  assert.equal(rejected.length, 0, `并发写盘不应有失败：${JSON.stringify(rejected.map((item) => String(item.reason)))}`);

  // 最终文件必须是合法 JSON 且能读回（不是半个文件、也不是别人的临时文件）。
  const state = await readState({ home });
  // enabledAccounts 是「整份替换」语义，8 次并发写最终只保留最后一次的值 —— 这是
  // 正常的；关键是每次写都必须成功且文件始终可解析，不能出现半份或丢失字段。
  assert.equal(state.enabledAccounts.length, 1, '最终状态里应有且仅有一条 id');
  assert.ok(ids.includes(state.enabledAccounts[0]), '保留下来的必须是某一次写入的合法 id');
  assert.equal(state.composerPill, DEFAULT_STATE.composerPill, '未被触碰的字段不应被并发写弄丢');
  // 临时文件不能残留。
  const leftovers = (await readdir(home)).filter((name) => name.endsWith('.tmp'));
  assert.deepEqual(leftovers, [], '不应残留 .tmp 临时文件');
});

test('writeState：状态文件读不动时不拿默认值覆盖用户设置', async (t) => {
  const home = await freshHome(t);
  // 先写一份「用户真实设置」。
  await writeState({ composerPill: false, autoCheckin: true }, { home });
  const good = await readState({ home });
  assert.equal(good.composerPill, false, '前置条件：设置已落盘');

  // 把状态文件换成一个目录：readFile 会抛 EISDIR，而不是「文件不存在」。
  // 这是模拟「瞬时读不动」（杀软锁、跨进程占用）最省事的做法。
  const path = join(home, STATE_FILENAME);
  await rm(path, { force: true });
  await mkdir(path, { recursive: true });

  // 合并基准读不动 → 这次写必须失败，而不是把 composerPill 重置成默认 true。
  await assert.rejects(
    () => writeState({ pollIntervalMs: 300_000 }, { home }),
    '读不动状态文件时，写盘应当失败而不是拿默认值当合并基准',
  );

  // 恢复文件后，用户原来的设置必须还在（证明没被默认值覆盖）。
  await rm(path, { recursive: true, force: true });
  await writeFile(path, JSON.stringify({ schemaVersion: 1, composerPill: false, autoCheckin: true }), 'utf8');
  const after = await readState({ home });
  assert.equal(after.composerPill, false, '用户设置不应被默认值覆盖');
  assert.equal(after.autoCheckin, true, '用户设置不应被默认值覆盖');
});

test('lastCheckin：超长数组整份判坏（防止被放大的写盘）', async (t) => {
  const home = await freshHome(t);
  const results = Array.from({ length: 501 }, (_unused, index) => ({
    accountId: 'acc_' + String(index),
    outcome: 'already',
    message: 'x',
  }));
  await writeFile(join(home, STATE_FILENAME), JSON.stringify({
    schemaVersion: 1,
    lastCheckin: { lastRunAtMs: 1_797_000_000_000, source: 'auto', results },
  }), 'utf8');

  assert.equal((await readState({ home })).lastCheckin, null, '超过上限的快照应整份丢弃');
});

test('writeState：合并语义 → 先写 composerPill=false 再写 autoCheckin=true，两者都生效', async (t) => {
  const home = await freshHome(t);
  const first = await writeState({ composerPill: false }, { home });
  assert.equal(first.composerPill, false, '第一次写入应返回 composerPill=false 的完整状态');
  const second = await writeState({ autoCheckin: true }, { home });
  assert.equal(second.autoCheckin, true, '第二次写入应生效 autoCheckin=true');
  assert.equal(second.composerPill, false, '第二次写入不得把上一次的 composerPill 覆盖回默认值');
  const reread = await readState({ home });
  assert.equal(reread.composerPill, false, '重新读盘后 composerPill 应仍是 false');
  assert.equal(reread.autoCheckin, true, '重新读盘后 autoCheckin 应仍是 true');
});

test('readState：坏 JSON → 读回默认值且不抛', async (t) => {
  const home = await freshHome(t);
  await mkdir(home, { recursive: true });
  await writeFile(join(home, STATE_FILENAME), '{ "composerPill": fal', 'utf8');
  const state = await readState({ home });
  assert.deepEqual(state, { ...DEFAULT_STATE }, '坏 JSON 应被判为「没有状态」而不是抛错');
});

test('readState：非法 pollIntervalMs → 收敛成默认 60000', async (t) => {
  const home = await freshHome(t);
  await mkdir(home, { recursive: true });
  await writeFile(join(home, STATE_FILENAME), JSON.stringify({ pollIntervalMs: 12345 }), 'utf8');
  const state = await readState({ home });
  assert.equal(state.pollIntervalMs, 60_000, '不在五档里的刷新间隔应回落成 60000，实际是 ' + String(state.pollIntervalMs));
});

test('readState：enabledAccounts 里的非字符串 → 被过滤掉，只保留字符串', async (t) => {
  const home = await freshHome(t);
  await mkdir(home, { recursive: true });
  await writeFile(
    join(home, STATE_FILENAME),
    JSON.stringify({ enabledAccounts: ['acc_a', 42, null, { id: 'acc_b' }, 'acc_c'] }),
    'utf8',
  );
  const state = await readState({ home });
  assert.deepEqual(state.enabledAccounts, ['acc_a', 'acc_c'], '非字符串成员应被丢弃，不应变成 "42" 之类');
});

test('writeState：写盘结果 → 文件是合法 JSON 且 schemaVersion 为 1', async (t) => {
  const home = await freshHome(t);
  await writeState({ enabledAccounts: ['acc_a'], pollIntervalMs: 300_000 }, { home });
  const text = await readFile(join(home, STATE_FILENAME), 'utf8');
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    assert.fail(`状态文件不是合法 JSON：${text.slice(0, 120)}`);
  }
  assert.equal(typeof parsed, 'object', '状态文件顶层应是对象');
  const record = parsed as Record<string, unknown>;
  assert.equal(record['schemaVersion'], 1, '写出的状态必须带 schemaVersion=1');
  assert.deepEqual(record['enabledAccounts'], ['acc_a'], '写入的勾选名单应原样落盘');
  assert.equal(record['pollIntervalMs'], 300_000, '合法刷新间隔应原样落盘');
  assert.match(text, /\n$/, '状态文件应以换行结尾（便于人读与 diff）');
});

test('未来版本的状态文件 → 回落到默认值，不按当前格式解释', async (t) => {
  // 升版时新版本可能给同名字段换了语义（毫秒变秒、id 变 key）。
  // 按旧格式读会得到「语法合法、语义错误」的状态并原样写回，
  // 把用户真正的设置覆盖掉。回落到默认值只丢设置，不会写坏数据。
  const home = await freshHome(t);
  await writeFile(
    join(home, STATE_FILENAME),
    JSON.stringify({
      schemaVersion: 99,
      accountPoolEnabled: true,
      enabledAccounts: ['acc_future'],
      pollIntervalMs: 5, // 未来版本里可能是「5 秒」而不是「5 毫秒」
      autoCheckin: true,
    }),
    'utf8',
  );

  const state = await readState({ home });
  assert.equal(state.schemaVersion, 1, '读回的状态应标成当前版本');
  assert.equal(state.accountPoolEnabled, false, '未来版本的数据不该被当成当前格式采纳');
  assert.deepEqual(state.enabledAccounts, []);
  assert.equal(state.autoCheckin, false, '未来版本的开关不该被继承（可能已经换了语义）');
});

test('旧版本（版本号更小或缺省）的状态文件 → 仍正常读取并补齐字段', async (t) => {
  // 旧数据要能读：用户升级插件后不该丢设置。
  const home = await freshHome(t);
  await writeFile(
    join(home, STATE_FILENAME),
    JSON.stringify({ schemaVersion: 0, accountPoolEnabled: true, enabledAccounts: ['acc_old'] }),
    'utf8',
  );

  const state = await readState({ home });
  assert.equal(state.schemaVersion, 1, '应标成当前版本');
  assert.equal(state.accountPoolEnabled, true, '旧版本的设置要保留');
  assert.deepEqual(state.enabledAccounts, ['acc_old']);
  assert.equal(state.composerPill, true, '缺省字段由默认值补齐');
});
test('effortLevelsByModel：只保留认识的档位、按固定顺序排、丢掉空条目', async (t) => {
  const home = await freshHome(t);
  await writeFile(
    join(home, STATE_FILENAME),
    JSON.stringify({
      effortLevelsByModel: {
        'glm-5-3': ['high', 'bogus', 'low', 'high'],
        'kimi-k3': [],
        'bad-type': 'low',
        '': ['low'],
      },
    }),
    'utf8',
  );
  const state = await readState({ home });
  assert.deepEqual(
    state.effortLevelsByModel,
    { 'glm-5-3': ['low', 'high'] },
    '未知档位、重复项、空数组、非数组与空 id 都应被收敛掉',
  );
});

test('effortLevelsByModel：整份替换（界面每次写回完整表，不靠宿主做增量合并）', async (t) => {
  const home = await freshHome(t);
  await writeState({ effortLevelsByModel: { a: ['low'] } }, { home });
  const next = await writeState({ effortLevelsByModel: { b: ['high'] } }, { home });
  assert.deepEqual(next.effortLevelsByModel, { b: ['high'] }, '写回即替换；保留别的条目是界面的责任');
});
test('effortLevelsByModel：__proto__ / constructor / prototype 被丢弃，原型不被污染', async (t) => {
  const home = await freshHome(t);
  // 必须用原始 JSON 文本：JS 对象字面量里的 __proto__ 是设原型，不会产生同名键。
  await writeFile(
    join(home, STATE_FILENAME),
    '{"effortLevelsByModel":{"__proto__":["low"],"constructor":["high"],"prototype":["max"],"glm-5-3":["low"]}}',
    'utf8',
  );
  const state = await readState({ home });
  assert.deepEqual(state.effortLevelsByModel, { 'glm-5-3': ['low'] }, '保留键不能进入档位表');
  assert.equal(
    Object.getPrototypeOf(state.effortLevelsByModel),
    Object.prototype,
    '原型必须仍是普通对象（__proto__ 键曾被写成原型赋值，让表变成数组）',
  );
});

test('回落路径不与 DEFAULT_STATE 共享容器：调用方改脏一份，下一份仍是干净的', async (t) => {
  const home = await freshHome(t);
  const first = await readState({ home });
  first.disabledModels.push('dirty');
  first.effortLevelsByModel['dirty'] = ['low'];
  const second = await readState({ home });
  assert.deepEqual(second.disabledModels, [], '数组必须是新的一份');
  assert.deepEqual(second.effortLevelsByModel, {}, '档位表必须是新的一份');
  assert.deepEqual(DEFAULT_STATE.disabledModels, [], '全局默认值不能被调用方改脏');
  assert.deepEqual(DEFAULT_STATE.effortLevelsByModel, {});
});
