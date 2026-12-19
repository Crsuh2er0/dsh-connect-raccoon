import test from 'node:test';
import assert from 'node:assert/strict';

import { createRuntime, type RuntimeOptions } from '../src/host/runtime.ts';
import { msUntilNextBeijingDay } from '../src/host/auto-checkin.ts';
import { DEFAULT_STATE, type PluginState } from '../src/state.ts';
import type { StoredAccount, Vault } from '../src/credentials/vault.ts';
import type { Accounts } from '../src/host/accounts.ts';
import type { RaccoonClient } from '../src/protocol/client.ts';
import { RaccoonError } from '../src/protocol/errors.ts';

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
  prepare?: (token: string) => Promise<{ claimToken: string; points: number }>;
  claim?: (token: string, input: { claimToken: string; captchaParam: string }) => Promise<{ grantedPoints: number; availablePoints: number }>;
  saveState?: (patch: Partial<Omit<PluginState, 'schemaVersion'>>) => Promise<PluginState>;
  setTimer?: RuntimeOptions['setTimer'];
  clearTimer?: RuntimeOptions['clearTimer'];
  now?: () => number;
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
    prepareDailyClaim: async (token: string) => {
      calls.push(`prepare:${token}`);
      return input.prepare === undefined ? { claimToken: `claim-${token}`, points: 300 } : input.prepare(token);
    },
    claimDailyPoints: async (token: string, claimInput: { claimToken: string; captchaParam: string }) => {
      calls.push(`claim:${token}`);
      return input.claim === undefined ? { grantedPoints: 300, availablePoints: 3300 } : input.claim(token, claimInput);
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
    now: input.now ?? (() => NOW),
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
    h.calls.filter((call) => call.startsWith('claim:')),
    [],
    '自动签到没有浏览器验证码，不能发 claim（空验证码会被上游拒绝）',
  );
  assert.deepEqual(
    h.calls.filter((call) => call.startsWith('prepare:')),
    ['prepare:token-acc_0000000000000001'],
    '应只调一次 prepare 检查可领资格',
  );
  h.runtime.dispose();
});

test('自动签到：结果来源标为 auto，浏览器据此自动补验证', async () => {
  const h = harness({ state: { autoCheckin: true } });
  h.runtime.syncAutoCheckin();
  await waitFor(() => h.state().lastAutoCheckinDay !== '');
  const status = await h.runtime.status();

  assert.equal(status.checkin.source, 'auto', '自动签到跑出的结果应标明来源');
  assert.equal(status.checkin.results[0]?.outcome, 'captcha-required', '可领账号应如实报需验证');
  h.runtime.dispose();
});

test('手动签到：结果来源标为 manual', async () => {
  const h = harness();
  await h.runtime.run('checkin', { accountIds: ['acc_0000000000000001'] });
  const status = await h.runtime.status();

  assert.equal(status.checkin.source, 'manual', '手动批量签到应标明 manual');
  h.runtime.dispose();
});

test('手动补领不改自动来源：自动那批仍是 auto，其余账号不会重新自动弹验证', async () => {
  const h = harness({
    accounts: [stored('acc_0000000000000001'), stored('acc_0000000000000002')],
    state: { autoCheckin: true },
  });
  h.runtime.syncAutoCheckin();
  await waitFor(() => h.state().lastAutoCheckinDay !== '');

  await h.runtime.run('checkin-prepare', { accountId: 'acc_0000000000000001' });
  const claimed = await h.runtime.run('checkin-claim', {
    accountId: 'acc_0000000000000001',
    captchaParam: 'verify-token',
  }) as { ok: boolean };
  assert.equal(claimed.ok, true, '手动补领应成功');

  const status = await h.runtime.status();
  assert.equal(status.checkin.source, 'auto', '手动补领后来源应保持 auto');
  const claimedRow = status.checkin.results.find((item) => item.accountId === 'acc_0000000000000001');
  const otherRow = status.checkin.results.find((item) => item.accountId === 'acc_0000000000000002');
  assert.equal(claimedRow?.outcome, 'claimed', '被补领的账号结果应更新为 claimed');
  assert.equal(otherRow?.outcome, 'captcha-required', '另一个账号仍保留需验证');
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

  assert.equal(h.calls.filter((call) => call.startsWith('prepare:')).length, 1, '同一账号只应准备一次');
  assert.equal(h.calls.filter((call) => call.startsWith('claim:')).length, 0, '自动签到不应发 claim');
  h.runtime.dispose();
});

test('自动签到：dispose 后不再发起写请求', async () => {
  let release: (() => void) | undefined;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const h = harness({
    accounts: [stored('acc_0000000000000001'), stored('acc_0000000000000002')],
    state: { autoCheckin: true },
    prepare: async (token) => {
      if (token.endsWith('0001')) await gate;
      return { claimToken: 'claim-' + token, points: 300 };
    },
  });
  h.runtime.syncAutoCheckin();
  await waitFor(() => h.calls.some((call) => call.startsWith('prepare:token-acc_0000000000000001')));
  h.runtime.dispose();
  release?.();
  await new Promise((resolve) => setTimeout(resolve, 30));

  assert.ok(!h.calls.some((call) => call.startsWith('claim:')), 'dispose 后不应再发写请求');
  assert.ok(!h.calls.some((call) => call.includes('acc_0000000000000002')), 'dispose 后不应再请求下一个账号');
});

test('自动签到：结果落盘，重启后仍能被页面读到（否则补领永远不触发）', async () => {
  const persisted: Array<Partial<PluginState>> = [];
  const h = harness({
    state: { autoCheckin: true },
    saveState: async (patch) => {
      persisted.push(patch);
      return h.state();
    },
  });
  h.runtime.syncAutoCheckin();
  await waitFor(() => persisted.some((patch) => patch.lastCheckin !== undefined));

  const written = persisted.find((patch) => patch.lastCheckin !== undefined)?.lastCheckin;
  assert.notEqual(written, undefined, '跑完必须把 lastCheckin 写进状态');
  assert.equal(written?.source, 'auto', '写盘的来源必须是 auto');
  assert.equal(written?.results[0]?.outcome, 'captcha-required', '需验证的结论必须一并写盘');
  h.runtime.dispose();
});

test('重启后：从状态文件读回的签到结果仍标为 auto 来源', async () => {
  const h = harness({
    state: {
      autoCheckin: true,
      lastAutoCheckinDay: '2026-12-14',
      lastCheckin: {
        lastRunAtMs: NOW,
        source: 'auto',
        results: [{ accountId: 'acc_0000000000000001', outcome: 'captcha-required', message: '可领取 300 积分' }],
      },
    },
  });
  const status = await h.runtime.status();

  assert.equal(status.checkin.source, 'auto', '重启后来源不能丢：页面靠它决定是否自动补领');
  assert.equal(status.checkin.lastRunAtMs, NOW, '重启后时间戳不能丢');
  assert.equal(status.checkin.results[0]?.outcome, 'captcha-required', '重启后结果不能丢');
  assert.deepEqual(h.calls, [], '同一天已跑过，重启后不该再打上游');
  h.runtime.dispose();
});

test('自动签到：写盘失败时不重复写第二次（避免一次失败变两次）', async () => {
  const patches: Array<Partial<PluginState>> = [];
  const h = harness({
    state: { autoCheckin: true },
    saveState: async (patch) => {
      patches.push(patch);
      throw new Error('disk full');
    },
  });
  h.runtime.syncAutoCheckin();
  await waitFor(() => patches.length > 0);
  await new Promise((resolve) => setTimeout(resolve, 30));

  assert.equal(patches.length, 1, '写盘失败时只该有一次尝试，不该补写第二次');
  assert.notEqual(patches[0]?.lastCheckin, undefined, '那一次尝试必须同时带上结果与日期');
  assert.equal(patches[0]?.lastAutoCheckinDay, '2026-12-14', '日期要与结果合并进同一次写');
  h.runtime.dispose();
});

test('手动批量签到也落盘：否则重启后 source 会从 manual 回退成 auto', async () => {
  const persisted: Array<Partial<PluginState>> = [];
  const h = harness({
    saveState: async (patch) => {
      persisted.push(patch);
      return h.state();
    },
  });
  await h.runtime.run('checkin', { accountIds: ['acc_0000000000000001'] });

  const written = persisted.find((patch) => patch.lastCheckin !== undefined)?.lastCheckin;
  assert.notEqual(written, undefined, '手动批次必须落盘');
  assert.equal(written?.source, 'manual', '落盘的来源必须是 manual');
  h.runtime.dispose();
});

test('checkin-claim 成功后落盘：补领结果不会随重启丢失', async () => {
  const persisted: Array<Partial<PluginState>> = [];
  const h = harness({
    state: { autoCheckin: true },
    saveState: async (patch) => {
      persisted.push(patch);
      return h.state();
    },
  });
  h.runtime.syncAutoCheckin();
  await waitFor(() => persisted.some((patch) => patch.lastCheckin !== undefined));
  persisted.length = 0;

  await h.runtime.run('checkin-prepare', { accountId: 'acc_0000000000000001' });
  await h.runtime.run('checkin-claim', { accountId: 'acc_0000000000000001', captchaParam: 'verify-token' });

  const written = persisted.find((patch) => patch.lastCheckin !== undefined)?.lastCheckin;
  assert.notEqual(written, undefined, 'claim 成功后必须落盘');
  assert.equal(written?.source, 'auto', '补领不改变来源：仍是自动那批');
  assert.equal(
    written?.results.find((item) => item.accountId === 'acc_0000000000000001')?.outcome,
    'claimed',
    '落盘的结果应反映已领取',
  );
  h.runtime.dispose();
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
    prepare: async (token) => {
      if (token.endsWith('0001')) await gate;
      return { claimToken: 'claim-' + token, points: 300 };
    },
  });
  h.runtime.syncAutoCheckin();
  await waitFor(() => h.calls.some((call) => call.startsWith('prepare:token-acc_0000000000000001')));

  const manual = h.runtime.run('checkin', { accountIds: ['acc_0000000000000002'] });
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.ok(
    !h.calls.some((call) => call.startsWith('prepare:token-acc_0000000000000002')),
    '自动签到未结束时手动签到不得插队',
  );

  release?.();
  await manual;
  assert.equal(
    h.calls.filter((call) => call.startsWith('prepare:token-acc_0000000000000002')).length,
    2,
    '自动与手动各自准备一次，串行不重入',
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
  assert.ok(h.calls.some((call) => call.startsWith('prepare:')), '到点应补跑一次');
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
  assert.ok(!h.calls.some((call) => call.startsWith('claim:')), '不应发出写请求');
  h.runtime.dispose();
});
test('签到：checkin 只 prepare，不拿空验证码发 claim', async () => {
  const seen: Array<{ claimToken: string; captchaParam: string }> = [];
  const h = harness({
    prepare: async () => ({ claimToken: 'claim-abc', points: 300 }),
    claim: async (_token, input) => {
      seen.push(input);
      return { grantedPoints: 300, availablePoints: 3300 };
    },
  });
  const result = await h.runtime.run('checkin', { accountIds: ['acc_0000000000000001'] }) as {
    results: Array<{ outcome: string; retry?: string }>;
  };

  assert.equal(result.results[0]?.outcome, 'captcha-required', '有可领积分但没有验证码时应如实报需验证');
  assert.equal(result.results[0]?.retry, 'captcha', '应提示重新验证');
  assert.deepEqual(seen, [], '绝不能用空 captchaParam 调 claim');
  assert.equal(h.calls.filter((call) => call.startsWith('claim:')).length, 0, '不应发写请求');
  h.runtime.dispose();
});

test('手动领取：prepare → 验证码 claim 成功，凭证不进浏览器', async () => {
  const seen: Array<{ claimToken: string; captchaParam: string }> = [];
  const h = harness({
    prepare: async () => ({ claimToken: 'claim-abc', points: 300 }),
    claim: async (_token, input) => {
      seen.push(input);
      return { grantedPoints: 300, availablePoints: 3300 };
    },
  });
  const prepared = await h.runtime.run('checkin-prepare', { accountId: 'acc_0000000000000001' }) as {
    ok: boolean;
    result: { outcome: string; points?: number; claimToken?: string };
  };
  assert.equal(prepared.ok, true, '准备应成功');
  assert.equal(prepared.result.outcome, 'ready', '有可领积分时 outcome 为 ready');
  assert.equal(prepared.result.points, 300, '应返回可领取积分数');
  assert.equal(prepared.result.claimToken, undefined, 'claim_token 不应出现在动作结果里');

  const claimed = await h.runtime.run('checkin-claim', {
    accountId: 'acc_0000000000000001',
    captchaParam: 'verify-token',
  }) as { ok: boolean; result: { outcome: string; grantedPoints?: number; availablePoints?: number } };
  assert.equal(claimed.ok, true, '领取应成功');
  assert.equal(claimed.result.outcome, 'claimed', '上游确认后才是 claimed');
  assert.equal(claimed.result.grantedPoints, 300, '应返回实际到账积分');
  assert.deepEqual(seen, [{ claimToken: 'claim-abc', captchaParam: 'verify-token' }], '宿主应使用暂存的凭证并带上验证码');
  h.runtime.dispose();
});

test('手动领取：缺 captchaParam 直接 bad-request，不调上游', async () => {
  const h = harness({ prepare: async () => ({ claimToken: 'claim-abc', points: 300 }) });
  await h.runtime.run('checkin-prepare', { accountId: 'acc_0000000000000001' });
  await assert.rejects(
    () => h.runtime.run('checkin-claim', { accountId: 'acc_0000000000000001', captchaParam: '' }),
    (error: unknown) => (error as { code?: string }).code === 'bad-request',
  );
  assert.equal(h.calls.filter((call) => call.startsWith('claim:')).length, 0, '空验证码不应发出 claim');
  h.runtime.dispose();
});

test('手动领取：没有先 prepare 就 claim → claim-expired 提示重新发起', async () => {
  const h = harness();
  const claimed = await h.runtime.run('checkin-claim', {
    accountId: 'acc_0000000000000001',
    captchaParam: 'verify-token',
  }) as { ok: boolean; result: { outcome: string; code?: string; retry?: string } };
  assert.equal(claimed.ok, false, '没有凭证应失败');
  assert.equal(claimed.result.code, 'claim-expired', '应提示凭证过期');
  assert.equal(claimed.result.retry, 'prepare', '应让界面重新发起领取');
  h.runtime.dispose();
});

test('签到：prepare 说没有可领积分 → already，不调用 claim', async () => {
  const h = harness({ prepare: async () => ({ claimToken: 'none', points: 0 }) });
  const result = await h.runtime.run('checkin', { accountIds: ['acc_0000000000000001'] }) as {
    results: Array<{ outcome: string }>;
  };

  assert.equal(result.results[0]?.outcome, 'already', '没有可领积分时是 already');
  assert.equal(h.calls.filter((call) => call.startsWith('claim:')).length, 0, '不该再发领取请求');
  h.runtime.dispose();
});

test('签到：上游要求验证码 → captcha-required，不谎报成功', async () => {
  const h = harness({
    claim: async () => {
      throw Object.assign(new Error('captcha required'), { upstreamCode: 1000201 });
    },
  });
  await h.runtime.run('checkin-prepare', { accountId: 'acc_0000000000000001' });
  const result = await h.runtime.run('checkin-claim', {
    accountId: 'acc_0000000000000001',
    captchaParam: 'verify-token',
  }) as { result: { outcome: string; code?: string; retry?: string } };

  assert.equal(result.result.outcome, 'captcha-required', '验证码无效应单独成一类');
  assert.equal(result.result.retry, 'captcha', '应提示重新验证');
  h.runtime.dispose();
});

test('手动领取：1000206 是领取失败，不是验证码要求', async () => {
  const h = harness({
    claim: async () => {
      throw Object.assign(new Error('claim failed'), { upstreamCode: 1000206 });
    },
  });
  await h.runtime.run('checkin-prepare', { accountId: 'acc_0000000000000001' });
  const result = await h.runtime.run('checkin-claim', {
    accountId: 'acc_0000000000000001',
    captchaParam: 'verify-token',
  }) as { result: { outcome: string; code?: string } };

  assert.equal(result.result.outcome, 'failed', '1000206 应是失败');
  assert.notEqual(result.result.outcome, 'captcha-required', '不能把领取失败报成需验证');
  assert.equal(result.result.retry, null, '领取失败不该让界面重新弹验证码');
  h.runtime.dispose();
});

test('手动领取：批量签到拿到的凭证被复用 → prepare 不再打第二次上游', async () => {
  const h = harness();
  await h.runtime.run('checkin', { accountIds: ['acc_0000000000000001'] });
  assert.equal(h.calls.filter((call) => call.startsWith('prepare:')).length, 1, '批量签到先 prepare 一次');

  const prepared = await h.runtime.run('checkin-prepare', { accountId: 'acc_0000000000000001' }) as {
    ok: boolean;
    result: { outcome: string; points?: number };
  };
  assert.equal(prepared.ok, true, '未过期的凭证应直接复用');
  assert.equal(prepared.result.outcome, 'ready');
  assert.equal(prepared.result.points, 300);
  assert.equal(h.calls.filter((call) => call.startsWith('prepare:')).length, 1, '不应重复 prepare（上游不保证幂等）');
  h.runtime.dispose();
});

test('手动领取：凭证 5 分钟过期 → claim-expired，且不发写请求', async () => {
  let clock = NOW;
  const h = harness({ now: () => clock });
  await h.runtime.run('checkin', { accountIds: ['acc_0000000000000001'] });
  clock = NOW + 5 * 60_000 + 1;

  const claimed = await h.runtime.run('checkin-claim', {
    accountId: 'acc_0000000000000001',
    captchaParam: 'verify-token',
  }) as { ok: boolean; result: { code?: string; retry?: string } };
  assert.equal(claimed.ok, false, '过期凭证应失败');
  assert.equal(claimed.result.code, 'claim-expired');
  assert.equal(claimed.result.retry, 'prepare', '应提示重新发起');
  assert.equal(h.calls.filter((call) => call.startsWith('claim:')).length, 0, '过期凭证绝不能发出去');
  h.runtime.dispose();
});

test('手动领取：非验证码失败会丢掉凭证 → 再 claim 只能重新 prepare', async () => {
  const h = harness({
    claim: async () => {
      throw new RaccoonError({ code: 'rate-limited', message: '操作过于频繁' });
    },
  });
  await h.runtime.run('checkin-prepare', { accountId: 'acc_0000000000000001' });
  const first = await h.runtime.run('checkin-claim', {
    accountId: 'acc_0000000000000001',
    captchaParam: 'verify-token',
  }) as { result: { outcome: string; code?: string } };
  assert.equal(first.result.outcome, 'failed');
  assert.equal(first.result.code, 'rate-limited');

  const second = await h.runtime.run('checkin-claim', {
    accountId: 'acc_0000000000000001',
    captchaParam: 'verify-token',
  }) as { result: { code?: string } };
  assert.equal(second.result.code, 'claim-expired', '限流失败后凭证应作废');
  assert.equal(h.calls.filter((call) => call.startsWith('claim:')).length, 1, '第二次不该再打上游');
  h.runtime.dispose();
});

test('签到：上游只给验证码文案、不给码 → 仍归为需验证（窄口径兜底）', async () => {
  const h = harness({
    claim: async () => {
      throw new Error('请完成人机验证后重试');
    },
  });
  await h.runtime.run('checkin-prepare', { accountId: 'acc_0000000000000001' });
  const result = await h.runtime.run('checkin-claim', {
    accountId: 'acc_0000000000000001',
    captchaParam: 'verify-token',
  }) as { result: { outcome: string; retry?: string } };

  assert.equal(result.result.outcome, 'captcha-required', '文案兜底应认出验证码要求');
  assert.equal(result.result.retry, 'captcha');
  h.runtime.dispose();
});

test('手动领取：验证码不可用（1000202）→ captcha-required，并给单独文案', async () => {
  const h = harness({
    claim: async () => {
      throw new RaccoonError({ code: 'captcha-unavailable', message: '服务不可用' });
    },
  });
  await h.runtime.run('checkin-prepare', { accountId: 'acc_0000000000000001' });
  const result = await h.runtime.run('checkin-claim', {
    accountId: 'acc_0000000000000001',
    captchaParam: 'verify-token',
  }) as { result: { outcome: string; message: string } };

  assert.equal(result.result.outcome, 'captcha-required');
  assert.match(result.result.message, /暂时不可用/, '不可用要与「验证码错误」区分开');
  h.runtime.dispose();
});

test('手动领取：1000205 领取处理中 → failed + retry=prepare', async () => {
  const h = harness({
    claim: async () => {
      throw Object.assign(new Error('processing'), { upstreamCode: 1000205 });
    },
  });
  await h.runtime.run('checkin-prepare', { accountId: 'acc_0000000000000001' });
  const result = await h.runtime.run('checkin-claim', {
    accountId: 'acc_0000000000000001',
    captchaParam: 'verify-token',
  }) as { result: { outcome: string; retry?: string; code?: string } };

  assert.equal(result.result.outcome, 'failed');
  assert.equal(result.result.retry, 'prepare', '处理中应让界面稍后重新查询结果');
  assert.equal(result.result.code, '1000205');
  h.runtime.dispose();
});

test('手动领取：验证码无效后同一凭证还能重试一次', async () => {
  let calls = 0;
  const h = harness({
    claim: async () => {
      calls += 1;
      if (calls === 1) throw Object.assign(new Error('captcha invalid'), { upstreamCode: 1000201 });
      return { grantedPoints: 300, availablePoints: 3300 };
    },
  });
  await h.runtime.run('checkin-prepare', { accountId: 'acc_0000000000000001' });
  const first = await h.runtime.run('checkin-claim', {
    accountId: 'acc_0000000000000001',
    captchaParam: 'bad-token',
  }) as { result: { outcome: string } };
  assert.equal(first.result.outcome, 'captcha-required', '第一次应提示重新验证');

  const second = await h.runtime.run('checkin-claim', {
    accountId: 'acc_0000000000000001',
    captchaParam: 'good-token',
  }) as { result: { outcome: string } };
  assert.equal(second.result.outcome, 'claimed', '同一凭证重试验证后应能领取');
  h.runtime.dispose();
});

test('手动领取：上游说已领取 → already，动作仍算成功且结果写进状态', async () => {
  const h = harness({
    claim: async () => {
      throw new RaccoonError({ code: 'already-claimed', message: '今天已经领过' });
    },
  });
  await h.runtime.run('checkin-prepare', { accountId: 'acc_0000000000000001' });
  const claimed = await h.runtime.run('checkin-claim', {
    accountId: 'acc_0000000000000001',
    captchaParam: 'verify-token',
  }) as { ok: boolean; result: { outcome: string } };

  assert.equal(claimed.ok, true, 'already 不是错误，是成功的结果');
  assert.equal(claimed.result.outcome, 'already');
  const status = await h.runtime.status();
  assert.equal(status.checkin.results[0]?.outcome, 'already', '结果应写进状态文档');
  h.runtime.dispose();
});

test('签到：无关的 already 文案不被当成已领取', async () => {
  const h = harness({
    claim: async () => {
      throw Object.assign(new Error('Already reported by upstream'), { upstreamCode: 1000206 });
    },
  });
  await h.runtime.run('checkin-prepare', { accountId: 'acc_0000000000000001' });
  const result = await h.runtime.run('checkin-claim', {
    accountId: 'acc_0000000000000001',
    captchaParam: 'verify-token',
  }) as { result: { outcome: string } };

  assert.equal(result.result.outcome, 'failed', '有稳定码时按码分类，不猜文案');
  h.runtime.dispose();
});
test('签到：上游以稳定码 captcha-required 拒绝 → 归类为需验证', async () => {
  const h = harness({
    claim: async () => {
      throw new RaccoonError({ code: 'captcha-required', message: '需要验证' });
    },
  });
  await h.runtime.run('checkin-prepare', { accountId: 'acc_0000000000000001' });
  const result = await h.runtime.run('checkin-claim', {
    accountId: 'acc_0000000000000001',
    captchaParam: 'verify-token',
  }) as { result: { outcome: string } };

  assert.equal(result.result.outcome, 'captcha-required', '稳定码应优先于文案');
  h.runtime.dispose();
});

test('签到：authorization_verify 保持失败，不被当成验证码', async () => {
  const h = harness({
    claim: async () => {
      throw new RaccoonError({ code: 'authorization-verify', message: '登录态已失效' });
    },
  });
  await h.runtime.run('checkin-prepare', { accountId: 'acc_0000000000000001' });
  const result = await h.runtime.run('checkin-claim', {
    accountId: 'acc_0000000000000001',
    captchaParam: 'verify-token',
  }) as { result: { outcome: string } };

  assert.equal(result.result.outcome, 'failed', '登录态失效不是验证码');
  h.runtime.dispose();
});
test('设置页目录保留已禁用模型，模型选择器仍然过滤', async () => {
  const id = 'sensenova-6.8-flash-lite';
  const h = harness({ state: { disabledModels: [id] } });
  const status = await h.runtime.status();
  const listed = status.catalog.models.find((model) => model.id === id);

  assert.ok(listed !== undefined, '已禁用的模型必须仍在设置列表里，否则无法重新勾选');
  assert.equal(listed.enabled, false, '列表里应显示为未勾选');
  assert.ok(!h.runtime.catalog().some((model) => model.id === id), '模型选择器不应包含它');
  h.runtime.dispose();
});
