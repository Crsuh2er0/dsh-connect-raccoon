import test from 'node:test';
import assert from 'node:assert/strict';

import { createRuntime, type Runtime } from '../src/host/runtime.ts';
import { parseCatalog, type Catalog, type CatalogModel } from '../src/protocol/catalog.ts';
import { DEFAULT_STATE, type PluginState } from '../src/state.ts';
import type { RaccoonClient } from '../src/protocol/client.ts';
import type { StoredAccount, Vault } from '../src/credentials/vault.ts';
import type { Accounts } from '../src/host/accounts.ts';
import type { DesktopProbe } from '../src/credentials/desktop.ts';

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

/** 内存版 Accounts：只实现运行时用到的部分。 */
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

/** 造运行时；目录可替换，`onCatalog` 的每次推送都记下来。 */
async function harness(input: { rows?: unknown[] } = {}): Promise<{
  runtime: Runtime;
  pushed: CatalogModel[][];
  state: () => PluginState;
  setCatalog: (rows: unknown[]) => void;
}> {
  const account = storedAccount('key1');
  let catalog: Catalog = parseCatalog(
    { code: 0, data: { categories: [{ models: input.rows ?? [{ model_name: 'glm-5-3' }] }] } },
    NOW,
  );
  let state: PluginState = { ...DEFAULT_STATE };
  const pushed: CatalogModel[][] = [];
  const runtime = createRuntime({
    vault: fakeVault(account),
    accounts: fakeAccounts(account),
    client: { async fetchCatalog() { return catalog; } } as unknown as RaccoonClient,
    state: () => state,
    saveState: async (patch) => {
      state = { ...state, ...patch };
      return state;
    },
    config: () => ({ enabled: true, reuseDesktop: false }),
    warn: () => undefined,
    openBrowser: () => true,
    now: () => NOW,
    onCatalog: (models) => { pushed.push([...models]); },
  });
  await runtime.warm();
  return {
    runtime,
    pushed,
    state: () => state,
    setCatalog: (rows) => {
      catalog = parseCatalog({ code: 0, data: { categories: [{ models: rows }] } }, NOW);
    },
  };
}

test('settings：勾选档位 → 目录出口带档位，adapter 收到的也是同一份', async () => {
  const h = await harness();
  try {
    const result = (await h.runtime.run('settings', {
      patch: { effortLevelsByModel: { 'glm-5-3': ['high', 'low'] } },
    })) as { ok: boolean; status: { catalog: { models: Array<{ id: string; reasoning: boolean; effortLevels: string[] }> } } };
    assert.equal(result.ok, true);
    assert.deepEqual(h.state().effortLevelsByModel, { 'glm-5-3': ['low', 'high'] }, '宿主按固定顺序收敛后落状态');

    const model = h.runtime.catalog()[0]!;
    assert.equal(model.reasoning, true, '勾了档位就打开档位控件');
    assert.deepEqual(model.effortLevels, ['low', 'high'], '目录出口带出手动档位');

    const last = h.pushed[h.pushed.length - 1]!;
    assert.deepEqual(last[0]?.effortLevels, ['low', 'high'], 'onCatalog 推送的必须也是同一份（adapter 靠它重建）');
    assert.deepEqual(result.status.catalog.models[0]?.effortLevels, ['low', 'high'], '状态文档同样带出档位');
  } finally {
    h.runtime.dispose();
  }
});

test('settings：取消全部档位 → 回到没有档位控件', async () => {
  const h = await harness();
  try {
    await h.runtime.run('settings', { patch: { effortLevelsByModel: { 'glm-5-3': ['low'] } } });
    assert.equal(h.runtime.catalog()[0]?.reasoning, true);

    await h.runtime.run('settings', { patch: { effortLevelsByModel: {} } });
    const model = h.runtime.catalog()[0]!;
    assert.equal(model.reasoning, false, '全部取消后不再给档位控件');
    assert.deepEqual(model.effortLevels, []);
  } finally {
    h.runtime.dispose();
  }
});

test('settings：非法档位被过滤，空数组条目被丢弃', async () => {
  const h = await harness();
  try {
    await h.runtime.run('settings', {
      patch: { effortLevelsByModel: { 'glm-5-3': ['bogus', 'medium'], 'kimi-k3': [] } },
    });
    assert.deepEqual(h.state().effortLevelsByModel, { 'glm-5-3': ['medium'] }, '只留认识的档位，空条目不留');
  } finally {
    h.runtime.dispose();
  }
});

test('settings：effortLevelsByModel 不是对象 → bad-request，且不改状态', async () => {
  const h = await harness();
  try {
    for (const bad of ['oops', ['low'], 42, null]) {
      await assert.rejects(
        () => h.runtime.run('settings', { patch: { effortLevelsByModel: bad } }),
        /effortLevelsByModel 必须是/,
        `${JSON.stringify(bad)} 必须被明确拒绝，不能当成「清空」静默处理`,
      );
    }
    assert.deepEqual(h.state().effortLevelsByModel, {}, '被拒绝的请求不该写状态');
  } finally {
    h.runtime.dispose();
  }
});

test('refresh：重新拉目录后手动勾选仍然生效（档位不随目录刷新丢失）', async () => {
  const h = await harness();
  try {
    await h.runtime.run('settings', { patch: { effortLevelsByModel: { 'glm-5-3': ['low', 'high'] } } });
    h.setCatalog([{ model_name: 'glm-5-3' }]);
    await h.runtime.run('refresh', { force: true });
    const model = h.runtime.catalog()[0]!;
    assert.deepEqual(model.effortLevels, ['low', 'high'], '刷新目录后仍按用户选择应用');
  } finally {
    h.runtime.dispose();
  }
});

test('目录出口：只给勾选的模型加档位，其余模型保持默认', async () => {
  const h = await harness({ rows: [{ model_name: 'glm-5-3' }, { model_name: 'kimi-k3' }] });
  try {
    await h.runtime.run('settings', { patch: { effortLevelsByModel: { 'glm-5-3': ['high'] } } });
    const byId = new Map(h.runtime.catalog().map((model) => [model.id, model]));
    assert.deepEqual(byId.get('glm-5-3')?.effortLevels, ['high']);
    assert.equal(byId.get('kimi-k3')?.reasoning, false, '没勾的模型不受影响');
    assert.deepEqual(byId.get('kimi-k3')?.effortLevels, []);
  } finally {
    h.runtime.dispose();
  }
});

test('settings：不在目录里的模型条目保留在状态里（整份写回不该抹掉别处）', async () => {
  const h = await harness();
  try {
    await h.runtime.run('settings', { patch: { effortLevelsByModel: { 'not-in-catalog': ['low'] } } });
    assert.deepEqual(h.state().effortLevelsByModel, { 'not-in-catalog': ['low'] }, '状态存整份表，目录上没有的 id 也保留');
    assert.equal(h.runtime.catalog()[0]?.reasoning, false, '匹配不上目录行时不影响其它模型');
  } finally {
    h.runtime.dispose();
  }
});
test('settings：档位表的值不是字符串数组 → bad-request，且不改状态', async () => {
  const h = await harness();
  try {
    for (const bad of [{ 'glm-5-3': 'low' }, { 'glm-5-3': [1] }, { 'glm-5-3': null }]) {
      await assert.rejects(
        () => h.runtime.run('settings', { patch: { effortLevelsByModel: bad } }),
        /effortLevelsByModel/,
        `${JSON.stringify(bad)} 必须被明确拒绝，不能静默当成「没勾」`,
      );
    }
    assert.deepEqual(h.state().effortLevelsByModel, {}, '被拒绝的请求不该写状态');
  } finally {
    h.runtime.dispose();
  }
});

test('settings：__proto__ 等保留键 → bad-request（不能当成普通模型 id 落盘）', async () => {
  const h = await harness();
  try {
    const polluted = JSON.parse('{"__proto__":["low"]}') as Record<string, string[]>;
    await assert.rejects(
      () => h.runtime.run('settings', { patch: { effortLevelsByModel: polluted } }),
      /保留键/,
    );
    assert.deepEqual(h.state().effortLevelsByModel, {});
  } finally {
    h.runtime.dispose();
  }
});
