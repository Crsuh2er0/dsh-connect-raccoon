import test from 'node:test';
import assert from 'node:assert/strict';

import { createRuntime, type RuntimeOptions } from '../src/host/runtime.ts';
import { msUntilNextBeijingDay } from '../src/host/auto-checkin.ts';
import { DEFAULT_STATE, type PluginState } from '../src/state.ts';
import type { StoredAccount, Vault } from '../src/credentials/vault.ts';
import type { Accounts } from '../src/host/accounts.ts';
import type { RaccoonClient } from '../src/protocol/client.ts';

/** 固定时钟：北京时间 2026-12-14 04:00。 */
const NOW = Date.parse('2026-12-13T20:00:00Z');

function stored(id: string, identity?: string): StoredAccount {
  return {
    schemaVersion: 1,
    id,
    accountKey: `key-${id}`,
    accessToken: `access-${id}`,
    refreshToken: 'refresh',
    expiresAtMs: Date.parse('2027-01-01T00:00:00Z'),
    refreshExpiresAtMs: 0,
    source: 'web',
    savedAtMs: 0,
    ...(identity === undefined ? {} : { identity }),
  };
}

/** 最小运行时依赖：只喂自动签到会用到的部分。 */
function harness(input: {
  accounts?: StoredAccount[];
  state?: Partial<PluginState>;
  bills?: (token: string) => Promise<unknown>;
  saveState?: (patch: Partial<Omit<PluginState, 'schemaVersion'>>) => Promise<PluginState>;
  setTimer?: RuntimeOptions['setTimer'];
  clearTimer?: RuntimeOptions['clearTimer'];
} = {}) {
  const list = input.accounts ?? [stored('acc_0000000000000001')];
  let state: PluginState = { ...DEFAULT_STATE, ...input.state };
  const calls: string[] = [];
  const vault = {
    rootDir: () => 'C:/tmp/raccoon-runtime-test',
    list: async () => list,
    get: async (id: string) => list.find((item) => item.id === id),
    save: async () => undefined,
    remove: async () => false,
    readSelected: async () => undefined,
    writeSelected: async () => undefined,
  } as unknown as Vault;
  const accounts = {
    accessToken: async (id: string) => `token-${id}`,
    usability: () => ({ usable: true }),
    cooldownMs: () => 0,
    markCooldown: () => undefined,
    credits: async () => undefined,
  } as unknown as Accounts;
  const client = {
    fetchBills: async (token: string) => {
      calls.push(`bills:${token}`);
      return input.bills === undefined ? { items: [] } : input.bills(token);
    },
    settingInfo: async (token: string) => {
      calls.push(`setting:${token}`);
      return {};
    },
  } as unknown as RaccoonClient;
  const runtime = createRuntime({
    vault,
    accounts,
    client,
    state: () => state,
    saveState: async (patch) => {
      if (input.saveState !== undefined) {
        await input.saveState(patch);
        return state;
      }
      state = { ...state, ...patch };
      return state;
    },
    config: () => ({ enabled: true, reuseDesktop: false }),
    warn: () => undefined,
    openBrowser: () => false,
    now: () => NOW,
    ...(input.setTimer === undefined ? {} : { setTimer: input.setTimer }),
    ...(input.clearTimer === undefined ? {} : { clearTimer: input.clearTimer }),
  });
  return { runtime, calls, state: () => state };
}

async function waitFor(predicate: () => boolean): Promise<void> {
  for (let index = 0; index < 100 && !predicate(); index += 1) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

test('自动签到：开启后为可签到账号跑一次并记下北京日期', async () => {
  const h = harness({ state: { autoCheckin: true } });
  h.runtime.syncAutoCheckin();
  await waitFor(() => h.state().lastAutoCheckinDay !== '');

  assert.equal(h.state().lastAutoCheckinDay, '2026-12-14', '应记下北京时间的今天');
  assert.deepEqual(
    h.calls.filter((call) => call.startsWith('setting:')),
    ['setting:token-acc_0000000000000001'],
    '应对账号触发一次发放',
  );
  h.runtime.dispose();
});

test('自动签到：开关关闭时不发任何请求', async () => {
  const h = harness();
  h.runtime.syncAutoCheckin();
  await new Promise((resolve) => setTimeout(resolve, 30));

  assert.deepEqual(h.calls, [], '关闭时不应碰上游');
  h.runtime.dispose();
});

test('自动签到：今天已经跑过就不再跑', async () => {
  const h = harness({ state: { autoCheckin: true, lastAutoCheckinDay: '2026-12-14' } });
  h.runtime.syncAutoCheckin();
  await new Promise((resolve) => setTimeout(resolve, 30));

  assert.deepEqual(h.calls, [], '同一天不应重复请求');
  h.runtime.dispose();
});

test('自动签到：企业版/教育版账号跳过', async () => {
  const h = harness({
    accounts: [stored('acc_0000000000000001'), stored('acc_0000000000000002', 'enterprise')],
    state: { autoCheckin: true },
  });
  h.runtime.syncAutoCheckin();
  await waitFor(() => h.state().lastAutoCheckinDay !== '');

  assert.ok(
    h.calls.every((call) => !call.includes('acc_0000000000000002')),
    '企业版账号不应发起签到',
  );
  h.runtime.dispose();
});
test('自动签到：没有账号时不记日期', async () => {
  const h = harness({ accounts: [], state: { autoCheckin: true } });
  h.runtime.syncAutoCheckin();
  await new Promise((resolve) => setTimeout(resolve, 30));

  assert.equal(h.state().lastAutoCheckinDay, '', '没有可签到的账号时不该占掉今天');
  h.runtime.dispose();
});

test('自动签到：saveState 失败后同一进程不再重复尝试', async () => {
  let attempts = 0;
  const h = harness({
    state: { autoCheckin: true },
    saveState: async () => {
      attempts += 1;
      throw new Error('disk full');
    },
  });
  h.runtime.syncAutoCheckin();
  await waitFor(() => attempts > 0);
  h.runtime.syncAutoCheckin();
  await new Promise((resolve) => setTimeout(resolve, 30));

  assert.equal(attempts, 1, '内存里的尝试记录应阻止同进程重复');
  h.runtime.dispose();
});

test('自动签到：多次 sync 只跑一次', async () => {
  const h = harness({ state: { autoCheckin: true } });
  h.runtime.syncAutoCheckin();
  h.runtime.syncAutoCheckin();
  await waitFor(() => h.state().lastAutoCheckinDay !== '');

  assert.equal(h.calls.filter((call) => call.startsWith('setting:')).length, 1, '同一账号只应发放一次');
  h.runtime.dispose();
});

test('自动签到：dispose 后不再发起写请求', async () => {
  let release: (() => void) | undefined;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const h = harness({
    accounts: [stored('acc_0000000000000001'), stored('acc_0000000000000002')],
    state: { autoCheckin: true },
    bills: async (token) => {
      if (token.endsWith('0001')) await gate;
      return { items: [] };
    },
  });
  h.runtime.syncAutoCheckin();
  await waitFor(() => h.calls.some((call) => call.startsWith('bills:token-acc_0000000000000001')));
  h.runtime.dispose();
  release?.();
  await new Promise((resolve) => setTimeout(resolve, 30));

  assert.ok(!h.calls.some((call) => call.startsWith('setting:')), 'dispose 后不应再发写请求');
  assert.ok(!h.calls.some((call) => call.includes('acc_0000000000000002')), 'dispose 后不应再请求下一个账号');
});

test('settings 动作不能写 lastAutoCheckinDay', async () => {
  const h = harness();
  await h.runtime.run('settings', { patch: { lastAutoCheckinDay: '2099-01-01' } });

  assert.equal(h.state().lastAutoCheckinDay, '', '宿主维护的字段不接受浏览器写入');
  h.runtime.dispose();
});
test('自动与手动签到串行：自动进行中时手动不会插队', async () => {
  let release: (() => void) | undefined;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const h = harness({
    accounts: [stored('acc_0000000000000001'), stored('acc_0000000000000002')],
    state: { autoCheckin: true },
    bills: async (token) => {
      if (token.endsWith('0001')) await gate;
      return { items: [] };
    },
  });
  h.runtime.syncAutoCheckin();
  await waitFor(() => h.calls.some((call) => call.startsWith('bills:token-acc_0000000000000001')));

  const manual = h.runtime.run('checkin', { accountIds: ['acc_0000000000000002'] });
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.ok(
    !h.calls.some((call) => call.startsWith('bills:token-acc_0000000000000002')),
    '自动签到未结束时手动签到不得插队',
  );

  release?.();
  await manual;
  assert.equal(
    h.calls.filter((call) => call.startsWith('setting:token-acc_0000000000000002')).length,
    2,
    '自动与手动各自发放一次，串行不重入',
  );
  h.runtime.dispose();
});
test('自动签到：零点定时器到点补跑并重排，关闭开关后清除', async () => {
  const timers: Array<{ callback: () => void; delayMs: number; unref?: () => void }> = [];
  const h = harness({
    state: { autoCheckin: true, lastAutoCheckinDay: '2026-12-14' },
    setTimer: (callback, delayMs) => {
      const handle = { callback, delayMs };
      timers.push(handle);
      return handle;
    },
    clearTimer: (handle) => {
      const index = timers.indexOf(handle as (typeof timers)[number]);
      if (index >= 0) timers.splice(index, 1);
    },
  });
  h.runtime.syncAutoCheckin();
  assert.equal(timers.length, 1, '开启后应排一个定时器');
  assert.equal(timers[0]?.delayMs, msUntilNextBeijingDay(NOW), '延迟应是到下一个北京零点的毫秒数');

  // 模拟日期翻篇后定时器触发。
  h.state().lastAutoCheckinDay = '2026-12-13';
  timers.shift()?.callback();
  await waitFor(() => h.state().lastAutoCheckinDay === '2026-12-14');
  assert.ok(h.calls.some((call) => call.startsWith('setting:')), '到点应补跑一次');
  await waitFor(() => timers.length === 1);

  h.state().autoCheckin = false;
  h.runtime.syncAutoCheckin();
  assert.equal(timers.length, 0, '关闭后不应再留定时器');
  h.runtime.dispose();
});

test('手动签到：企业版账号得到 unsupported 且不发写请求', async () => {
  const h = harness({ accounts: [stored('acc_0000000000000002', 'enterprise')] });
  const result = await h.runtime.run('checkin', { accountIds: ['acc_0000000000000002'] }) as {
    results: Array<{ outcome: string }>;
  };

  assert.equal(result.results[0]?.outcome, 'unsupported', '企业版应被本地拒绝');
  assert.ok(!h.calls.some((call) => call.startsWith('setting:')), '不应发出写请求');
  h.runtime.dispose();
});
