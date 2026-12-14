import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createRuntime, type Runtime } from '../src/host/runtime.ts';
import { parseCatalog } from '../src/protocol/catalog.ts';
import type { Catalog } from '../src/protocol/catalog.ts';
import type { ProbeAttempt } from '../src/protocol/effort.ts';
import { DEFAULT_STATE, type PluginState } from '../src/state.ts';
import type { RaccoonClient } from '../src/protocol/client.ts';
import type { StoredAccount, Vault } from '../src/credentials/vault.ts';
import type { Accounts } from '../src/host/accounts.ts';
import type { DesktopProbe } from '../src/credentials/desktop.ts';
import type { LoginManager } from '../src/host/login.ts';
import type { CheckinResult } from '../src/host/status.ts';

const NOW = 1_760_000_000_000;

/** 一条内存账号。 */
function storedAccount(accountKey: string): StoredAccount {
  return {
    schemaVersion: 1,
    id: `acc_${accountKey}`,
    accountKey,
    accessToken: 'TOKEN_A',
    refreshToken: 'REFRESH_A',
    expiresAtMs: NOW + 10 * 60 * 1000,
    refreshExpiresAtMs: NOW + 24 * 60 * 60 * 1000,
    source: 'web',
    savedAtMs: NOW - 60_000,
  };
}

/** 内存版 Vault。 */
function fakeVault(account: StoredAccount): Vault {
  return {
    rootDir: () => '<mem>',
    async list() { return [account]; },
    async get(id) { return id === account.id ? account : undefined; },
    async save() {},
    async remove() { return true; },
    async readSelected() { return account.id; },
    async writeSelected() {},
  };
}

/** 内存版 Accounts：只实现探测链路用到的部分，其余给保守默认。 */
function fakeAccounts(account: StoredAccount): Accounts {
  const noDesktop: DesktopProbe = { outcome: 'missing', message: 'no desktop', atMs: NOW };
  return {
    async list() { return [account]; },
    async get(id) { return id === account.id ? account : undefined; },
    async selected() { return account.id; },
    async select() {},
    async remove() { return true; },
    async probeDesktop() { return noDesktop; },
    async adoptDesktop() { return { ok: false, reason: 'desktop-missing' }; },
    async accessToken() { return account.accessToken; },
    async credits() { return undefined; },
    usability: () => ({ usable: true }),
    markCooldown() {},
    cooldownMs: () => 0,
  };
}

/** 假客户端：fetchCatalog 读一个可替换的目录句柄；probeEffort 按脚本依次返回。 */
function fakeClient(input: {
  catalog: Catalog;
  probeScript: readonly ProbeAttempt[];
}): { client: RaccoonClient; probeCalls: { current: number }; setCatalog: (next: Catalog) => void } {
  let probeCall = 0;
  const probeCalls = { current: 0 };
  let catalog = input.catalog;
  const setCatalog = (next: Catalog): void => { catalog = next; };
  const client: RaccoonClient = {
    async fetchCatalog() { return catalog; },
    async fetchBalance() { throw new Error('unused'); },
    async chatStream() { throw new Error('unused'); },
    async probeEffort() {
      probeCalls.current += 1;
      const next = input.probeScript[probeCall];
      probeCall += 1;
      return next ?? { accepted: false, refusal: false };
    },
    async startQr() { throw new Error('unused'); },
    async pollQr() { throw new Error('unused'); },
    qrContent: () => '',
    async exchangeAuthorizationCode() { throw new Error('unused'); },
    async fetchUserInfo() { return {}; },
    async confirmIamSession() { return undefined; },
    async prepareDailyClaim() { throw new Error('unused'); },
    async claimDailyPoints() { throw new Error('unused'); },
  };
  return { client, probeCalls, setCatalog };
}

/** 一次探测全部档位都被接受的脚本（baseline + sentinel 拒绝 + 三档接受）。 */
const ALL_ACCEPTED: ProbeAttempt[] = [
  { accepted: true, refusal: false },
  { accepted: false, refusal: true },
  { accepted: true, refusal: false },
  { accepted: true, refusal: false },
  { accepted: true, refusal: false },
];

/** 造运行时；探测缓存落在临时目录。 */
async function harness(input: {
  probeScript: readonly ProbeAttempt[];
  catalogRows?: unknown[];
}): Promise<{
  runtime: Runtime;
  probeCalls: { current: number };
  probePath: string;
  warnings: string[];
  setCatalog: (rows: unknown[]) => void;
  dispose: () => void;
}> {
  const account = storedAccount('key1');
  const catalog = parseCatalog(
    { code: 0, data: { categories: [{ models: input.catalogRows ?? [{ model_name: 'glm-5-3' }] }] } },
    NOW,
  );
  const { client, probeCalls, setCatalog } = fakeClient({ catalog, probeScript: input.probeScript });
  const dir = await mkdtemp(join(tmpdir(), 'raccoon-probe-rt-'));
  const probePath = join(dir, 'probe.json');
  let state: PluginState = { ...DEFAULT_STATE };
  const warnings: string[] = [];
  const runtime = createRuntime({
    vault: fakeVault(account),
    accounts: fakeAccounts(account),
    client,
    state: () => state,
    saveState: async (patch) => {
      state = { ...state, ...patch };
      return state;
    },
    config: () => ({ enabled: true, reuseDesktop: false }),
    warn: (message) => { warnings.push(message); },
    openBrowser: () => true,
    now: () => NOW,
    probeCachePath: () => probePath,
  });
  await runtime.warm();
  return {
    runtime,
    probeCalls,
    probePath,
    warnings,
    setCatalog: (rows: unknown[]) =>
      setCatalog(parseCatalog({ code: 0, data: { categories: [{ models: rows }] } }, NOW)),
    dispose: () => runtime.dispose(),
  };
}

test('probe-effort：探测全部通过 → 目录行回填档位，reasoning 打开', async () => {
  const h = await harness({ probeScript: ALL_ACCEPTED });
  try {
    const result = (await h.runtime.run('probe-effort', {})) as {
      ok: boolean;
      accountId: string;
      results: Array<{ modelId: string; validation: string; efforts: string[]; cached: boolean }>;
    };
    assert.equal(result.ok, true);
    assert.equal(result.results[0]?.validation, 'validating');
    assert.deepEqual(result.results[0]?.efforts, ['low', 'medium', 'high']);
    assert.equal(result.results[0]?.cached, false, '首次探测不命中缓存');

    const model = h.runtime.catalog()[0]!;
    assert.equal(model.reasoning, true, '探测通过后开关打开');
    assert.deepEqual(model.effortLevels, ['low', 'medium', 'high'], '目录回填档位');
  } finally {
    h.dispose();
  }
});

test('probe-effort：再次触发命中缓存，不再花积分重测', async () => {
  const h = await harness({ probeScript: ALL_ACCEPTED });
  try {
    await h.runtime.run('probe-effort', {});
    const callsAfterFirst = h.probeCalls.current;
    assert.equal(callsAfterFirst, 5, '首次探测发了 5 次请求');

    const second = (await h.runtime.run('probe-effort', {})) as {
      results: Array<{ validation: string; cached: boolean }>;
    };
    assert.equal(h.probeCalls.current, callsAfterFirst, '命中缓存后不再发探测请求');
    assert.equal(second.results[0]?.cached, true);
    assert.equal(second.results[0]?.validation, 'validating');
  } finally {
    h.dispose();
  }
});

test('probe-effort：探测为 non-validating → 不提供档位', async () => {
  const script: ProbeAttempt[] = [
    { accepted: true, refusal: false },
    { accepted: true, refusal: false }, // sentinel 被接受
  ];
  const h = await harness({ probeScript: script });
  try {
    const result = (await h.runtime.run('probe-effort', {})) as {
      results: Array<{ validation: string; efforts: string[] }>;
    };
    assert.equal(result.results[0]?.validation, 'non-validating');
    assert.deepEqual(result.results[0]?.efforts, []);

    const model = h.runtime.catalog()[0]!;
    assert.equal(model.reasoning, false, 'non-validating 时开关关闭');
    assert.deepEqual(model.effortLevels, []);
  } finally {
    h.dispose();
  }
});

test('probe-effort：modelIds 指定模型 → 只探测指定的，目录里的其余模型不动', async () => {
  const h = await harness({
    probeScript: ALL_ACCEPTED,
    catalogRows: [{ model_name: 'glm-5-3' }, { model_name: 'kimi-k3' }],
  });
  try {
    const result = (await h.runtime.run('probe-effort', { modelIds: ['glm-5-3', 'not-exist'] })) as {
      results: Array<{ modelId: string; validation: string; efforts: string[]; cached: boolean }>;
    };
    assert.equal(h.probeCalls.current, 5, '只探测指定的一个模型（5 次请求），其余不发');

    const glm = result.results.find((item) => item.modelId === 'glm-5-3')!;
    assert.equal(glm.validation, 'validating');
    assert.deepEqual(glm.efforts, ['low', 'medium', 'high']);

    // 目录里不存在的 id：如实记 unknown，不抛错、不编造结果。
    const missing = result.results.find((item) => item.modelId === 'not-exist')!;
    assert.equal(missing.validation, 'unknown');
    assert.deepEqual(missing.efforts, []);
    assert.equal(missing.cached, false);

    // 未指定的模型完全不受影响：没有档位，也没有验证结论。
    const kimi = h.runtime.catalog().find((model) => model.id === 'kimi-k3')!;
    assert.equal(kimi.reasoning, false);
    assert.deepEqual(kimi.effortLevels, []);
    assert.equal(kimi.effortValidation, undefined);
  } finally {
    h.dispose();
  }
});

test('probe-effort：暂态 unknown 不落缓存（一次抖动不冻结 14 天）', async () => {
  // 第一次探测：baseline 即沉默 → unknown。unknown 不落盘，否则一次网络抖动
  // 会把「未探测」冻结 14 天，后面的重测全部命中陈旧的 unknown。
  const script: ProbeAttempt[] = [
    { accepted: false, refusal: false },
    ...ALL_ACCEPTED,
  ];
  const h = await harness({ probeScript: script });
  try {
    const first = (await h.runtime.run('probe-effort', {})) as {
      results: Array<{ validation: string; cached: boolean }>;
    };
    assert.equal(first.results[0]?.validation, 'unknown');
    assert.equal(h.probeCalls.current, 1, 'baseline 沉默即停止，只发了 1 次请求');

    // 第二次探测（同一脚本继续）：这次走完整流程，不应命中任何缓存。
    const second = (await h.runtime.run('probe-effort', {})) as {
      results: Array<{ validation: string; efforts: string[]; cached: boolean }>;
    };
    assert.equal(second.results[0]?.validation, 'validating', 'unknown 未落缓存，重测正常进行');
    assert.equal(second.results[0]?.cached, false);
    assert.deepEqual(second.results[0]?.efforts, ['low', 'medium', 'high']);
  } finally {
    h.dispose();
  }
});

test('probe-effort：目录刷新后从缓存回填档位（不触发探测）', async () => {
  const h = await harness({ probeScript: ALL_ACCEPTED });
  try {
    await h.runtime.run('probe-effort', {});
    const callsAfterProbe = h.probeCalls.current;

    // 上游换了目录（行仍存在、能力字段未变）：refresh 后应从缓存回填，
    // 而不是因为缓存未命中重新探测。
    h.setCatalog([{ model_name: 'glm-5-3' }]);
    await h.runtime.run('refresh', { force: true });

    assert.equal(h.probeCalls.current, callsAfterProbe, '刷新目录不触发探测请求');
    const model = h.runtime.catalog()[0]!;
    assert.equal(model.reasoning, true, '刷新后档位开关从缓存回填');
    assert.deepEqual(model.effortLevels, ['low', 'medium', 'high'], '刷新后档位列表从缓存回填');
  } finally {
    h.dispose();
  }
});
