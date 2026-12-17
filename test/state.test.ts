import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { STATE_FILENAME } from '../src/constants.ts';
import { DEFAULT_STATE, readState, writeState } from '../src/state.ts';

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
