/**
 * 运行时：把仓库、账号、目录、登录与上游客户端编成一份「界面能读的状态 + 能执行的动作」。
 *
 * 这一层是**唯一**持有可变状态的地方（目录缓存、最近换号记录、签到结果）。
 * 它不做渲染（那是浏览器半边）、不做协议解析（那是 `protocol/`）、
 * 也不决定令牌怎么续（那是 `credentials/`）。
 *
 * 不变量：① 任何动作都不把令牌写进返回值；② 目录永远有值（最差是内置兜底），
 * 因为空目录会让模型选择器整组消失且不会自己恢复。
 *
 * @module dsh-connect-raccoon/host/runtime
 */

import { CATALOG_TTL_MS, PROVIDER, VERSION } from '../constants.ts';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  FALLBACK_CATALOG,
  applyEffortProbe,
  parseCatalog,
  visibleModels,
  type Catalog,
  type CatalogModel,
} from '../protocol/catalog.ts';
import { probeEffort, type EffortProbeResult } from '../protocol/effort.ts';
import {
  fingerprintOf,
  isDecisive,
  lookup,
  probeCachePath,
  readProbeCache,
  writeProbeCache,
  type EffortProbeRecord,
} from '../protocol/effort-store.ts';
import { RaccoonError } from '../protocol/errors.ts';
import type { RaccoonClient } from '../protocol/client.ts';
import type { DesktopProbe } from '../credentials/desktop.ts';
import { accountIdFor, decodeJwtFacts, type StoredAccount, type Vault } from '../credentials/vault.ts';
import type { Accounts } from './accounts.ts';
import { pickAccount } from './pool.ts';
import { beijingDay, msUntilNextBeijingDay } from './auto-checkin.ts';
import { createLoginManager, type LoginManager, type LoginView } from './login.ts';
import { buildStatus, type CheckinPreparation, type CheckinResult, type CheckinSource, type StatusDocument } from './status.ts';
import type { PluginState } from '../state.ts';
import type { RaccoonAction } from './routes.ts';

/** 自动签到定时器句柄的最小形状（Node 的 Timeout 有 unref；测试注入的可以是空对象）。 */
export interface AutoCheckinTimer {
  unref?: () => void;
}

/** 运行时依赖。 */
export interface RuntimeOptions {
  vault: Vault;
  accounts: Accounts;
  client: RaccoonClient;
  /** 读当前插件状态。 */
  state: () => PluginState;
  /** 合并写入插件状态并返回写入后的完整状态。 */
  saveState: (patch: Partial<Omit<PluginState, 'schemaVersion'>>) => Promise<PluginState>;
  /** 应用配置。 */
  config: () => { enabled: boolean; reuseDesktop: boolean };
  warn: (message: string) => void;
  /** 用系统默认浏览器打开 URL。 */
  openBrowser: (url: string) => boolean;
  /** 目录变化后通知 adapter 重建 profiles。 */
  onCatalog?: (models: readonly CatalogModel[]) => void;
  now?: () => number;
  /** 排定时器的实现（测试注入）；默认 `setTimeout`。 */
  setTimer?: (callback: () => void, delayMs: number) => AutoCheckinTimer;
  /** 清定时器的实现（测试注入）；默认 `clearTimeout`。 */
  clearTimer?: (handle: AutoCheckinTimer) => void;
  /** 探测结论缓存文件路径（测试注入）；默认 `~/.dsh/.raccoon-probe.json`。 */
  probeCachePath?: () => string;
}

/** 运行时。 */
export interface Runtime {
  /** 构建状态文档（会按需刷新缓存，但不会主动发上游请求）。 */
  status(): Promise<StatusDocument>;
  /** 执行一个白名单动作。 */
  run(action: RaccoonAction, body: Record<string, unknown>): Promise<unknown>;
  /** 当前可见目录（adapter 与模型发现都读它）。 */
  catalog(): readonly CatalogModel[];
  /** 启动后预热：目录、桌面端收号、账号续期。 */
  warm(): Promise<void>;
  /** 同步自动签到定时器：开启时补一次并排下一次，关闭时清掉。 */
  syncAutoCheckin(): void;
  /** 登录管理器（卸载时要 dispose）。 */
  login: LoginManager;
  /** 释放资源。 */
  dispose(): void;
}

/** 最近一次换号记录；只在内存里。 */
interface FailoverRecord {
  atMs: number;
  fromId: string;
  toId: string;
  reason: string;
}

/**
 * 建运行时。
 *
 * @param options - 仓库、账号、上游客户端与状态读写。
 * @returns 运行时。
 */
export function createRuntime(options: RuntimeOptions): Runtime {
  const now = options.now ?? ((): number => Date.now());
  const setTimer = options.setTimer
    ?? ((callback: () => void, delayMs: number): AutoCheckinTimer => setTimeout(callback, delayMs));
  const clearTimer = options.clearTimer
    ?? ((handle: AutoCheckinTimer): void => { clearTimeout(handle as ReturnType<typeof setTimeout>); });
  /** 目录缓存；初始就是兜底表（选择器不能空着）。 */
  let catalog: Catalog = { models: [...FALLBACK_CATALOG], fetchedAtMs: 0, source: 'fallback' };
  let catalogError: string | null = null;
  /** 探测结论缓存；进程内一份，写盘用 effort-store 的整份重写。 */
  let probeRecords: EffortProbeRecord[] = [];
  /** 缓存文件的加载是一次性异步操作；重复调用共享同一个 promise。 */
  let probeCachePromise: Promise<EffortProbeRecord[]> | undefined;
  let desktopProbe: DesktopProbe | null = null;
  let lastFailover: FailoverRecord | null = null;
  let lastCheckin: { lastRunAtMs: number | null; results: CheckinResult[]; source: CheckinSource | null } = {
    lastRunAtMs: null,
    results: [],
    source: null,
  };
  let disposed = false;
  /** 自动签到的下一次触发句柄；开关关闭或卸载时清掉。 */
  let autoCheckinTimer: AutoCheckinTimer | undefined;
  /** 签到串行队列：自动与手动不能同时读「今天没领过」再各写一次。 */
  let checkinTail: Promise<void> = Promise.resolve();
  /** 每个账号 prepare 出来的一次性领取凭证：只留宿主内存，不进浏览器。 */
  const preparedClaims = new Map<string, { claimToken: string; points: number; expiresAtMs: number }>();
  /** 领取凭证的本地有效期；过期就当没准备过，让界面重新发起。 */
  const CLAIM_TOKEN_TTL_MS = 5 * 60_000;
  /** 本进程已经尝试过的自动签到日期：saveState 失败时也不重复打上游。 */
  let autoCheckinAttemptDay = '';

  /** 目录写入口：唯一一处更新缓存 + 通知 adapter。 */
  const setCatalog = (next: Catalog, error: string | null): void => {
    catalog = next;
    catalogError = error;
    options.onCatalog?.(visibleModels(next.models, options.state().disabledModels, { showHidden: options.state().showHiddenModels }));
  };

  /** 拉一次目录；失败保留旧目录并记下原因（绝不清空）。 */
  const refreshCatalog = async (accessToken: string | undefined): Promise<void> => {
    if (accessToken === undefined) return;
    try {
      const live = await options.client.fetchCatalog(accessToken);
      // 目录刷新后回填探测结论：缓存按「账号 + 目录行指纹」命中，指纹变了
      // 自动作废重测；没有记录的行保持未探测（reasoning=false）。
      const account = await anyUsableAccount();
      const records = await loadProbeCache();
      const models = live.models.map((model) => {
        if (account === undefined) return model;
        const hit = lookup(records, account.id, fingerprintOf(model), now());
        return hit === undefined ? model : applyEffortProbe(model, hit.result);
      });
      setCatalog({ ...live, models }, null);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      catalogError = message;
      // 保留旧目录：目录是能活过重启的事实，一次失败不该让它消失。
      if (catalog.source === 'fallback') setCatalog({ ...catalog }, message);
      options.warn(`刷新模型目录失败（继续使用现有目录）：${message}`);
    }
  };

  /** 读取探测结论缓存（进程内只加载一次；读不到当空缓存，探测可以重跑）。 */
  const loadProbeCache = async (): Promise<EffortProbeRecord[]> => {
    if (probeCachePromise === undefined) {
      const path = options.probeCachePath?.() ?? probeCachePath();
      probeCachePromise = readProbeCache(path).then((records) => {
        probeRecords = records;
        return records;
      });
    }
    return probeCachePromise;
  };

  /**
   * 挑一个可用于「读目录」等只读操作的账号。
   *
   * 目录与桌面端探测都不该因为「用户还没勾选池成员」而失败 ——
   * 这里退回到「当前选用，其次第一个可用账号」。
   */
  const anyUsableAccount = async (): Promise<StoredAccount | undefined> => {
    const selected = await options.vault.readSelected();
    if (selected !== undefined) {
      const account = await options.vault.get(selected);
      if (account !== undefined) return account;
    }
    const all = await options.vault.list();
    return all[0];
  };

  const login: LoginManager = createLoginManager({
    client: options.client,
    warn: options.warn,
    openBrowser: options.openBrowser,
    now,
    // 状态里的轮询间隔真正生效：此前它只被存下、界面上也没有入口，等于死字段。
    pollIntervalMs: () => options.state().pollIntervalMs,
    async toAccount(input) {
      const facts = decodeJwtFacts(input.accessToken);
      const refreshFacts = input.refreshToken === '' ? {} : decodeJwtFacts(input.refreshToken);
      const key = facts.accountKey ?? refreshFacts.accountKey ?? input.accessToken;
      return {
        schemaVersion: 1,
        id: accountIdFor(key),
        accountKey: key,
        accessToken: input.accessToken,
        refreshToken: input.refreshToken,
        expiresAtMs: facts.expiresAtMs ?? 0,
        refreshExpiresAtMs: refreshFacts.expiresAtMs ?? 0,
        source: input.source,
        savedAtMs: now(),
        ...(input.nickname === undefined ? {} : { nickname: input.nickname }),
        ...(input.identity === undefined ? {} : { identity: input.identity }),
        ...(input.orgName === undefined ? {} : { orgName: input.orgName }),
        ...(input.orgRole === undefined ? {} : { orgRole: input.orgRole }),
      };
    },
    async save(account) {
      await options.vault.save(account);
      await options.vault.writeSelected(account.id);
    },
    async validate(accessToken) {
      try {
        await options.client.fetchCatalog(accessToken);
        return true;
      } catch {
        return false;
      }
    },
  });

  /** 当前账号对应的可用令牌；读不到就返回 undefined（不抛给界面）。 */
  const tokenOfSelected = async (): Promise<string | undefined> => {
    const account = await anyUsableAccount();
    if (account === undefined) return undefined;
    try {
      return await options.accounts.accessToken(account.id);
    } catch (error) {
      options.warn(`取账号令牌失败：${error instanceof Error ? error.message : String(error)}`);
      return undefined;
    }
  };

  /** 状态文档里「下一次请求实际会用谁」的理由文案。 */
  const effectiveOf = async (): Promise<{ id: string | undefined; reason: string }> => {
    const state = options.state();
    const selected = await options.vault.readSelected();
    const all = await options.vault.list();
    const candidates = all.map((account) => ({
      id: account.id,
      inPool: state.enabledAccounts.includes(account.id),
      usable: options.accounts.usability(account).usable,
      credits: undefined as number | undefined,
      nearestExpiryMs: undefined as number | undefined,
      expiresAtMs: account.expiresAtMs,
    }));
    // 这里不查余额：状态文档要快，余额由 UI 那一路异步补。
    const choice = pickAccount({
      poolEnabled: state.accountPoolEnabled,
      currentId: selected,
      candidates,
      nowMs: now(),
    });
    return { id: choice.id, reason: choice.reason };
  };

  const buildStatusDocument = async (): Promise<StatusDocument> => {
    const state = options.state();
    const selected = await options.vault.readSelected();
    const all = await options.vault.list();
    const effective = await effectiveOf();
    const entries = await Promise.all(
      all.map(async (account) => ({
        account,
        usable: options.accounts.usability(account),
        credits: await options.accounts.credits(account.id),
        cooldownMs: options.accounts.cooldownMs(account.id),
      })),
    );
    return buildStatus({
      provider: PROVIDER,
      enabled: options.config().enabled,
      nowMs: now(),
      desktop: desktopProbe,
      accounts: entries,
      currentAccountId: selected,
      effectiveAccountId: effective.id,
      effectiveReason: effective.reason,
      poolEnabled: state.accountPoolEnabled,
      memberIds: state.enabledAccounts,
      lastFailover,
      catalog: {
        source: catalog.source,
        fetchedAtMs: catalog.fetchedAtMs === 0 ? null : catalog.fetchedAtMs,
        error: catalogError,
        // 设置页要能看到并重新勾选已禁用的模型：这里只按 hidden 过滤，
        // 禁用状态由每行的 `enabled` 字段表达。模型选择器走 catalog()/onCatalog，
        // 那条路径仍然按 disabledModels 过滤。
        models: visibleModels(catalog.models, [], { showHidden: state.showHiddenModels }),
      },
      login: login.view(),
      checkin: lastCheckin,
      state,
      reuseDesktop: options.config().reuseDesktop,
    });
  };

  /** 动作失败时抛出的错误带稳定 code（路由层把它放进响应）。 */
  const actionError = (code: string, message: string): RaccoonError =>
    Object.assign(new Error(message), { code }) as RaccoonError;

  /** 校验 body 里的账号 id 存在。 */
  /**
   * 把桌面端探测的分类码翻成一句能让用户立刻行动的话。
   *
   * @param code - `DesktopReason` 之一（也可能是 adoptDesktop 自己给的配置类原因）。
   * @returns 面向用户的一句话。
   */
  const desktopHint = (code: string): string => {
    switch (code) {
      case 'desktop-missing':
        return '本机没找到小浣熊桌面端的登录态（~/.box-agent、~/.office-raccoon/agent、%APPDATA%\\office-raccoon\\agent 下都没有 auth.json）。先打开客户端登录一次；仍找不到就用 RACCOON_AUTH_FILE 指定文件。没有客户端就用「网页登录」或「扫码登录」';
      case 'desktop-unreadable':
        return '找到了客户端凭据文件，但都读不动（权限被拒或被占用）。检查这些文件的权限，或用网页登录';
      case 'desktop-no-token':
        return '客户端凭据文件在，但里面没有可用的登录令牌 —— 先在小浣熊客户端里登录一次，再回来点这个按钮';
      case 'desktop-encrypted':
        return '客户端凭据是加密的，本插件解不开。请改用网页登录';
      default:
        return `没能从桌面端读到登录态（${code}）`;
    }
  };

  const requireAccountId = (body: Record<string, unknown>): string => {
    const id = body['accountId'];
    if (typeof id !== 'string' || id === '') throw actionError('bad-request', '缺少 accountId');
    return id;
  };

  /**
   * 读一个**可选**的字符串数组字段。
   *
   * 缺省返回 `undefined`（表示「全部/默认」）；给了但不是字符串数组就明确报错。
   * 不能像以前那样「不是数组就当没给」—— 那样界面传错类型时会被静默当成
   * 「导出全部」，用户以为只导了一个号，实际把整池都写进了文件。
   */
  const readOptionalIds = (body: Record<string, unknown>, field: string): string[] | undefined => {
    const value = body[field];
    if (value === undefined) return undefined;
    if (!Array.isArray(value) || !value.every((item): item is string => typeof item === 'string')) {
      throw actionError('bad-request', `${field} 必须是字符串数组`);
    }
    return value;
  };

  return {
    login,
    catalog: () => visibleModels(catalog.models, options.state().disabledModels, { showHidden: options.state().showHiddenModels }),

    async status() {
      // 状态读得快：目录过期时才在后台刷新，不阻塞这一次响应。
      if (now() - catalog.fetchedAtMs > CATALOG_TTL_MS) {
        void tokenOfSelected().then((token) => refreshCatalog(token));
      }
      if (desktopProbe === null && options.config().reuseDesktop) {
        desktopProbe = await options.accounts.probeDesktop();
      }
      return await buildStatusDocument();
    },

    async run(action, body) {
      switch (action) {
        case 'refresh': {
          const force = body['force'] === true;
          if (desktopProbe === null || force) desktopProbe = await options.accounts.probeDesktop();
          await refreshCatalog(await tokenOfSelected());
          return { ok: true, status: await buildStatusDocument() };
        }

        case 'login-web':
          return { ok: true, login: await login.startWeb() };

        case 'login-qr':
          return { ok: true, login: await login.startQr() };

        case 'login-status':
          return { ok: true, login: login.view() };

        case 'cancel-login':
          await login.cancel();
          return { ok: true, login: login.view() };

        case 'adopt-desktop': {
          const probe = desktopProbe ?? (await options.accounts.probeDesktop());
          desktopProbe = probe;
          const adopted = await options.accounts.adoptDesktop(probe);
          if (!adopted.ok) {
            // 错误码是给程序看的，「没装客户端」和「装了但没登录」要给出不同的可执行建议，
            // 否则用户只会看到一句「没能读到登录态」，不知道该去装还是去登录。
            const code = adopted.reason ?? 'desktop-missing';
            throw actionError(code, desktopHint(code));
          }
          return { ok: true, accountId: adopted.account?.id, status: await buildStatusDocument() };
        }

        case 'switch-account': {
          await options.accounts.select(requireAccountId(body));
          return { ok: true, status: await buildStatusDocument() };
        }

        case 'remove-account': {
          const id = requireAccountId(body);
          await options.accounts.remove(id);
          const selected = await options.vault.readSelected();
          if (selected === id) {
            const remaining = await options.vault.list();
            await options.vault.writeSelected(remaining[0]?.id);
          }
          const state = options.state();
          if (state.enabledAccounts.includes(id)) {
            await options.saveState({ enabledAccounts: state.enabledAccounts.filter((item) => item !== id) });
          }
          return { ok: true, status: await buildStatusDocument() };
        }

        case 'members': {
          const ids = readOptionalIds(body, 'ids');
          if (ids === undefined) throw actionError('bad-request', '缺少 ids');
          const known = new Set((await options.vault.list()).map((account) => account.id));
          const filtered = ids.filter((id) => known.has(id));
          await options.saveState({ enabledAccounts: filtered });
          return { ok: true, status: await buildStatusDocument() };
        }

        case 'settings': {
          const patch = body['patch'];
          if (patch === null || typeof patch !== 'object' || Array.isArray(patch)) {
            throw actionError('bad-request', 'patch 必须是对象');
          }
          const record = patch as Record<string, unknown>;
          const allowed: Partial<Omit<PluginState, 'schemaVersion'>> = {};
          if (Array.isArray(record['disabledModels'])) {
            allowed.disabledModels = record['disabledModels'].filter((item): item is string => typeof item === 'string');
          }
          if (typeof record['accountPoolEnabled'] === 'boolean') allowed.accountPoolEnabled = record['accountPoolEnabled'];
          if (typeof record['composerPill'] === 'boolean') allowed.composerPill = record['composerPill'];
          if (typeof record['pollIntervalMs'] === 'number') allowed.pollIntervalMs = record['pollIntervalMs'];
          if (typeof record['autoCheckin'] === 'boolean') allowed.autoCheckin = record['autoCheckin'];
          if (typeof record['showHiddenModels'] === 'boolean') allowed.showHiddenModels = record['showHiddenModels'];
          if (Array.isArray(record['enabledAccounts'])) {
            allowed.enabledAccounts = record['enabledAccounts'].filter((item): item is string => typeof item === 'string');
          }
          const next = await options.saveState(allowed);
          options.onCatalog?.(visibleModels(catalog.models, next.disabledModels, { showHidden: next.showHiddenModels }));
          if (allowed.autoCheckin !== undefined) syncAutoCheckin();
          return { ok: true, status: await buildStatusDocument() };
        }

        case 'test-account': {
          const id = requireAccountId(body);
          const modelId = typeof body['modelId'] === 'string' ? body['modelId'] : undefined;
          const outcome = await testAccount(id, modelId);
          return { ok: outcome.outcome === 'ok', probe: outcome };
        }

        case 'probe-effort': {
          const ids = readOptionalIds(body, 'modelIds')
            ?? visibleModels(catalog.models, [], { showHidden: options.state().showHiddenModels }).map((model) => model.id);
          const account = await anyUsableAccount();
          if (account === undefined) {
            throw actionError('no-account', '没有可用账号，先登录或导入账号');
          }
          const token = await options.accounts.accessToken(account.id);
          if (token === undefined) {
            throw actionError('no-token', '取不到账号令牌，无法探测');
          }
          const results = await probeEffortForModels(account.id, token, ids);
          return { ok: true, accountId: account.id, results };
        }

        case 'checkin': {
          const ids = readOptionalIds(body, 'accountIds') ?? options.state().enabledAccounts;
          // 与自动签到共用一条串行队列：两边同时跑会各自读一次「今天没领过」。
          const results = await serializeCheckin(() => runCheckin(ids, 'manual'));
          return { ok: true, results };
        }

        case 'checkin-prepare': {
          const id = requireAccountId(body);
          const result = await serializeCheckin(() => checkinPrepare(id));
          return result.outcome === 'failed'
            ? { ok: false, error: { code: result.code ?? 'upstream-error', message: result.message }, result }
            : { ok: true, result };
        }

        case 'checkin-claim': {
          const id = requireAccountId(body);
          const captchaParam = body['captchaParam'];
          if (typeof captchaParam !== 'string' || captchaParam === '') {
            throw actionError('bad-request', '缺少 captchaParam：请先完成人机验证');
          }
          const result = await serializeCheckin(() => checkinClaim(id, captchaParam));
          if (result.outcome === 'claimed' || result.outcome === 'already') {
            const kept = lastCheckin.results.filter((item) => item.accountId !== id);
            // 手动领取保留原来的来源：自动签到跑出来的那批结果仍是自动来源，
            // 浏览器不该因为用户手动补领一个账号就把其余账号重新自动弹验证。
            lastCheckin = { lastRunAtMs: now(), results: [...kept, result], source: lastCheckin.source };
            return { ok: true, result };
          }
          return { ok: false, error: { code: result.code ?? 'upstream-error', message: result.message }, result };
        }

        case 'export-accounts': {
          const requested = readOptionalIds(body, 'accountIds');
          const all = await options.vault.list();
          const ids = requested ?? all.map((account) => account.id);
          const chosen = all.filter((account) => ids.includes(account.id));
          const preview = chosen.map((account) => ({
            id: account.id,
            nickname: account.nickname ?? null,
            identity: account.identity ?? null,
            orgName: account.orgName ?? null,
            source: account.source,
            expiresAtMs: account.expiresAtMs,
            hasAccessToken: account.accessToken !== '',
            hasRefreshToken: account.refreshToken !== '',
          }));
          // 令牌不进页面：完整导出写成一个文件，页面只拿脱敏预览与那个路径。
          const path = await writeExport(chosen);
          return {
            ok: true,
            count: chosen.length,
            path,
            text: JSON.stringify({ version: 1, accounts: preview }, null, 2),
          };
        }

        case 'import-accounts': {
          const text = body['text'];
          if (typeof text !== 'string' || text.trim() === '') {
            throw actionError('bad-request', '请粘贴导入内容');
          }
          const outcome = await importAccounts(text);
          return { ok: true, imported: outcome.imported, skipped: outcome.skipped };
        }

        default: {
          throw actionError('bad-request', `未知动作：${String(action)}`);
        }
      }
    },

    async warm() {
      if (disposed) return;
      if (options.config().reuseDesktop) {
        desktopProbe = await options.accounts.probeDesktop();
        if (desktopProbe.credential !== undefined) {
          await options.accounts.adoptDesktop(desktopProbe);
        }
      }
      await refreshCatalog(await tokenOfSelected());
      syncAutoCheckin();
    },

    syncAutoCheckin,

    dispose() {
      disposed = true;
      clearAutoCheckinTimer();
      preparedClaims.clear();
      login.dispose();
    },
  };

  /** 测一个账号此刻可用性：发一次真实的最小对话（会花钱，所以按次点击）。 */
  async function testAccount(id: string, modelId?: string): Promise<{ accountId: string; outcome: string; message: string; atMs: number }> {
    const model = modelId ?? catalog.models[0]?.id ?? FALLBACK_CATALOG[0]?.id ?? 'sensenova-6.8-flash-lite';
    try {
      const token = await options.accounts.accessToken(id);
      const response = await options.client.chatStream({
        accessToken: token,
        body: {
          model,
          messages: [{ role: 'user', content: 'ping' }],
          stream: false,
          max_tokens: 1,
        },
      });
      await response.text().catch(() => '');
      return { accountId: id, outcome: 'ok', message: '可用', atMs: now() };
    } catch (error) {
      const failure = error instanceof RaccoonError ? error : undefined;
      const outcome =
        failure?.code === 'rate-limited'
          ? 'rate-limited'
          : failure?.code === 'out-of-credit'
            ? 'out-of-credit'
            : failure?.code === 'authorization-verify'
              ? 'rejected'
              : 'failed';
      return {
        accountId: id,
        outcome,
        message: error instanceof Error ? error.message : String(error),
        atMs: now(),
      };
    }
  }

  /**
   * 对一组模型逐个探测思考强度，结论写缓存并回填目录。
   *
   * **串行**执行：每个模型最多 5 次探测请求（baseline + sentinel + 三档），
   * 并发会把上游的限流墙变成错误风暴，也会让用户在等待时看到一片「unknown」。
   * 单个模型的探测失败不影响其余模型 —— 探测花积分，一次抖动不该浪费整批。
   *
   * @param accountId - 发起探测的账号 id。
   * @param token - 该账号的访问令牌。
   * @param modelIds - 要探测的模型 id。
   * @returns 每模型的探测结果（含缓存命中标记）。
   */
  async function probeEffortForModels(
    accountId: string,
    token: string,
    modelIds: readonly string[],
  ): Promise<Array<{ modelId: string; validation: EffortProbeResult['validation']; efforts: string[]; cached: boolean }>> {
    const path = options.probeCachePath?.() ?? probeCachePath();
    const records = await loadProbeCache();
    const results: Array<{ modelId: string; validation: EffortProbeResult['validation']; efforts: string[]; cached: boolean }> = [];
    for (const modelId of modelIds) {
      const model = catalog.models.find((item) => item.id === modelId);
      if (model === undefined) {
        results.push({ modelId, validation: 'unknown', efforts: [], cached: false });
        continue;
      }
      // 缓存新鲜则直接用，不再花积分重测。
      const hit = lookup(records, accountId, fingerprintOf(model), now());
      if (hit !== undefined) {
        results.push({ modelId, validation: hit.result.validation, efforts: hit.result.efforts, cached: true });
        continue;
      }
      // 单模型的探测整体包住：client 已把网络异常归一成沉默，这里兜住其余
      // 意外（例如探测逻辑自身抛错），记一条 unknown 继续下一个模型，
      // 兑现「单模型失败不中断整批」。
      let result;
      try {
        result = await probeEffort({
          send: (effort) =>
            options.client.probeEffort({ accessToken: token, model: model.id, ...(effort === undefined ? {} : { effort }) }),
          isStopped: () => disposed,
        });
      } catch (error) {
        options.warn(`模型 ${model.id} 的思考强度探测异常（跳过该模型）：${error instanceof Error ? error.message : String(error)}`);
        results.push({ modelId, validation: 'unknown', efforts: [], cached: false });
        continue;
      }
      if (disposed) break;
      // 只缓存确定性结论：暂态 unknown（网络抖动形态）不落盘 —— 否则一次抖动
      // 会把「未探测」冻结 14 天，后面的重测全部命中陈旧的 unknown。
      if (isDecisive(result.validation)) {
        await writeProbeCache(records, { accountId, fingerprint: fingerprintOf(model), result, atMs: now() }, path)
          .then((next) => {
            records.length = 0;
            records.push(...next);
          })
          .catch((error: unknown) => {
            // 缓存写不动不该让探测白做：结果照常返回，下次再写。
            options.warn(`写探测缓存失败（结果仍可用）：${error instanceof Error ? error.message : String(error)}`);
          });
      }
      results.push({ modelId, validation: result.validation, efforts: result.efforts, cached: false });
    }
    // 回填目录：本轮实际探测过的行按结论更新（non-validating/unknown 也要回填，
    // 清掉可能残留的陈旧档位；缓存命中的行由目录刷新路径负责，这里不动）。
    const probed = new Map(results.filter((item) => !item.cached).map((item) => [item.modelId, item]));
    const models = catalog.models.map((model) => {
      const fresh = probed.get(model.id);
      if (fresh === undefined) return model;
      return applyEffortProbe(model, { validation: fresh.validation, efforts: fresh.efforts });
    });
    setCatalog({ ...catalog, models }, null);
    return results;
  }

  /**
   * 签到错误 → 稳定分类。上游码优先，文案兜底只用于旧版本没有码的情况。
   *
   * 注意：`1000206` 是「领取失败」，不是验证码要求；验证码缺失/无效是 `1000201`。
   * 这条曾把两者写反，导致真正的领取失败被报成「需验证」并且不再重试。
   */
  function classifyCheckinError(error: unknown): { outcome: CheckinResult['outcome']; code: string | null; retry: 'captcha' | 'prepare' | null; message: string } {
    const message = error instanceof Error ? error.message : String(error);
    const code = error instanceof RaccoonError ? error.code : undefined;
    const upstreamCode = (error as { upstreamCode?: unknown }).upstreamCode;
    const upstream = String(upstreamCode ?? '');
    // 旧版上游可能只给中文文案、不给稳定码：窄口径兜底，且必须排除鉴权类失败
    // （「登录态已失效」不该被当成「需要验证码」）。
    const captchaByText =
      upstream === ''
      && /验证码|人机验证|滑块|captcha/i.test(message)
      && !/登录|授权|authorization|unauthor/i.test(message);
    if (
      code === 'captcha-required'
      || code === 'captcha-invalid'
      || code === 'captcha-unavailable'
      || upstream === '1000201'
      || upstream === '1000202'
      || captchaByText
    ) {
      return {
        outcome: 'captcha-required',
        code: code ?? (upstream === '' ? null : upstream),
        retry: 'captcha',
        message: code === 'captcha-unavailable'
          ? '人机验证暂时不可用，请稍后重试'
          : '需要人机验证：在设置页点「领取积分」完成验证，或稍后重试',
      };
    }
    if (code === 'claim-expired' || upstream === '1000203' || upstream === '1000207') {
      return { outcome: 'failed', code: code ?? upstream, retry: 'prepare', message: '领取凭证已过期，请重新发起领取' };
    }
    if (code === 'claim-processing' || upstream === '1000205') {
      return { outcome: 'failed', code: code ?? upstream, retry: 'prepare', message: '领取正在处理中，请稍后查看结果' };
    }
    // 文案兜底同样要窄：只在没有稳定码时认，且英文只认「已领取」这类短语，
    // 免得把 'Already reported' 之类的无关失败当成「今天已领过」。
    const alreadyByText =
      upstream === ''
      && (code === undefined || code === 'upstream-error')
      && /已领取|已领过|already\s+(claimed|checked|received)/i.test(message);
    if (code === 'already-claimed' || upstream === '1000204' || alreadyByText) {
      return { outcome: 'already', code: code ?? (upstream === '' ? null : upstream), retry: null, message: '今天已经领过' };
    }
    if (code === 'rate-limited') {
      return { outcome: 'failed', code: code ?? upstream, retry: 'prepare', message: '操作过于频繁，请稍后再试' };
    }
    return { outcome: 'failed', code: code ?? (upstream === '' ? null : upstream), retry: null, message };
  }

  /** 账号是否没有个人签到权益（企业版/教育版）。 */
  async function checkinUnsupported(id: string): Promise<boolean> {
    const account = await options.vault.get(id);
    return account !== undefined && (account.identity === 'enterprise' || account.identity === 'education');
  }

  /**
   * 准备一个账号的每日领取：只调 `daily-claim/prepare`，不写上游。
   *
   * 返回 `points > 0` 时界面要先做阿里云验证码，把验证串交给 `checkin-claim`；
   * 自动签到走同一条路径但没有浏览器验证码，因此只报 `captcha-required`。
   */
  async function checkinPrepare(id: string): Promise<CheckinPreparation> {
    try {
      if (await checkinUnsupported(id)) {
        return { accountId: id, outcome: 'unsupported', message: '企业版/教育版账号不支持个人签到', code: null, retry: null };
      }
      // 自动签到（或上一次 prepare）已经拿到过未过期的凭证：直接复用，不再打一次 prepare。
      // 上游的 prepare 不保证幂等，同一账号连调两次可能让先前的 claim_token 作废。
      const cached = preparedClaims.get(id);
      if (cached !== undefined) {
        if (cached.expiresAtMs > now()) {
          return {
            accountId: id,
            outcome: 'ready',
            message: `可领取 ${String(cached.points)} 积分，完成验证后到账`,
            points: cached.points,
            code: null,
            retry: null,
          };
        }
        preparedClaims.delete(id);
      }
      const token = await options.accounts.accessToken(id);
      if (disposed) return { accountId: id, outcome: 'cancelled', message: '插件已卸载，未发起签到', code: null, retry: null };
      const prepared = await options.client.prepareDailyClaim(token);
      if (prepared.points <= 0) {
        preparedClaims.delete(id);
        return { accountId: id, outcome: 'already', message: '今天没有可领取的积分', code: null, retry: null };
      }
      // 凭证留在宿主内存里等 checkin-claim 取用：浏览器只拿得到积分数，
      // 拿不到 claim_token（页面里任何脚本都不该有机会带走它）。
      preparedClaims.set(id, { claimToken: prepared.claimToken, points: prepared.points, expiresAtMs: now() + CLAIM_TOKEN_TTL_MS });
      return {
        accountId: id,
        outcome: 'ready',
        message: `可领取 ${String(prepared.points)} 积分，完成验证后到账`,
        points: prepared.points,
        code: null,
        retry: null,
      };
    } catch (error) {
      const failure = classifyCheckinError(error);
      const outcome: CheckinPreparation['outcome'] = failure.outcome === 'already' ? 'already' : 'failed';
      // prepare 阶段没法弹验证码：需要验证码时建议改走「领取积分」，而不是把
      // retry='captcha' 和 outcome='failed' 一起丢给界面（契约里没有这种组合）。
      const retry = failure.retry === 'captcha' ? null : failure.retry;
      const message = failure.retry === 'captcha' ? '上游要求先完成人机验证：请到「账号池」点该账号的「领取积分」' : failure.message;
      return { accountId: id, outcome, message, code: failure.code, retry };
    }
  }

  /**
   * 带验证码完成一个账号的领取：`prepare` → `claim`。
   *
   * `captchaParam` 必须非空。空串发给上游只会得到 1000201（验证码无效），
   * 之前固定传空串导致签到永远失败。
   */
  async function checkinClaim(id: string, captchaParam: string): Promise<CheckinResult> {
    try {
      if (await checkinUnsupported(id)) {
        return { accountId: id, outcome: 'unsupported', message: '企业版/教育版账号不支持个人签到', code: null, retry: null };
      }
      const prepared = preparedClaims.get(id);
      if (prepared === undefined || prepared.expiresAtMs <= now()) {
        preparedClaims.delete(id);
        return { accountId: id, outcome: 'failed', message: '领取凭证已过期，请重新发起领取', code: 'claim-expired', retry: 'prepare' };
      }
      const token = await options.accounts.accessToken(id);
      if (disposed) return { accountId: id, outcome: 'cancelled', message: '插件已卸载，未发起签到', code: null, retry: null };
      const claimed = await options.client.claimDailyPoints(token, { claimToken: prepared.claimToken, captchaParam });
      preparedClaims.delete(id);
      // 到账后立刻把余额缓存标脏，状态文档里下一次会显示新余额。
      await options.accounts.credits(id, { force: true }).catch(() => undefined);
      return {
        accountId: id,
        outcome: 'claimed',
        message: `已领取 ${String(claimed.grantedPoints)} 积分`,
        code: null,
        retry: null,
        grantedPoints: claimed.grantedPoints,
        availablePoints: claimed.availablePoints,
      };
    } catch (error) {
      const failure = classifyCheckinError(error);
      // 验证码无效/不可用时保留凭证：桌面端也是拿同一个 claim_token 让用户重试验证。
      if (failure.outcome !== 'captcha-required') preparedClaims.delete(id);
      return { accountId: id, outcome: failure.outcome, message: failure.message, code: failure.code, retry: failure.retry };
    }
  }

  /** 批量签到（自动/手动）入口：现在只调 prepare，把「需要验证码」如实报回去。 */
  async function checkinOne(id: string): Promise<CheckinResult> {
    if (await checkinUnsupported(id)) {
      return { accountId: id, outcome: 'unsupported', message: '企业版/教育版账号不支持个人签到', code: null, retry: null };
    }
    try {
      const token = await options.accounts.accessToken(id);
      if (disposed) return { accountId: id, outcome: 'cancelled', message: '插件已卸载，未发起签到', code: null, retry: null };
      const prepared = await options.client.prepareDailyClaim(token);
      if (prepared.points <= 0) {
        return { accountId: id, outcome: 'already', message: '今天没有可领取的积分', code: null, retry: null };
      }
      // 把凭证留给 checkin-prepare / checkin-claim：否则浏览器自动补验证时还要再 prepare 一次。
      preparedClaims.set(id, { claimToken: prepared.claimToken, points: prepared.points, expiresAtMs: now() + CLAIM_TOKEN_TTL_MS });
      return {
        accountId: id,
        outcome: 'captcha-required',
        message: `可领取 ${String(prepared.points)} 积分：在设置页点「领取积分」完成验证`,
        code: 'captcha-required',
        retry: 'captcha',
      };
    } catch (error) {
      const failure = classifyCheckinError(error);
      return { accountId: id, outcome: failure.outcome, message: failure.message, code: failure.code, retry: failure.retry };
    }
  }

  /** 可签到的账号：池成员优先，没勾选时用全部账号；企业版/教育版跳过。 */
  async function checkinIds(): Promise<string[]> {
    const state = options.state();
    const all = await options.vault.list();
    const members = all.filter((account) => state.enabledAccounts.includes(account.id));
    const candidates = members.length > 0 ? members : all;
    return candidates
      .filter((account) => account.identity !== 'enterprise' && account.identity !== 'education')
      .map((account) => account.id);
  }

  /** 跑一批签到并把结果记进状态文档；`source` 标明是自动还是手动发起。 */
  async function runCheckin(ids: readonly string[], source: CheckinSource): Promise<CheckinResult[]> {
    const results: CheckinResult[] = [];
    for (const id of ids) {
      if (disposed) break;
      results.push(await checkinOne(id));
    }
    if (!disposed) lastCheckin = { lastRunAtMs: now(), results, source };
    return results;
  }

  /** 串行执行签到：自动与手动同时触发时不能各自读一次「今天没领过」再各写一次。 */
  function serializeCheckin<T>(task: () => Promise<T>): Promise<T> {
    const run = checkinTail.then(task, task);
    checkinTail = run.then(() => undefined, () => undefined);
    return run;
  }

  /** 自动签到：每个北京时间日期最多跑一次；结果写进状态文档并持久化日期。 */
  function runAutoCheckin(): Promise<void> {
    return serializeCheckin(async () => {
      if (disposed || !options.state().autoCheckin) return;
      const today = beijingDay(now());
      // 内存里的尝试记录也算数：saveState 失败时同一进程不重复打上游。
      if (options.state().lastAutoCheckinDay === today || autoCheckinAttemptDay === today) return;
      const ids = await checkinIds();
      if (ids.length === 0) return;
      autoCheckinAttemptDay = today;
      const results = await runCheckin(ids, 'auto');
      if (disposed) return;
      await options.saveState({ lastAutoCheckinDay: today });
      const unfinished = results.filter(
        (item) => item.outcome === 'failed' || item.outcome === 'captcha-required',
      ).length;
      if (unfinished > 0) options.warn(`自动签到：${String(unfinished)} 个账号未完成（详见插件设置页）`);
    });
  }

  function clearAutoCheckinTimer(): void {
    if (autoCheckinTimer !== undefined) {
      clearTimer(autoCheckinTimer);
      autoCheckinTimer = undefined;
    }
  }

  /** 排下一次北京时间零点后的签到；开关关着就不排。 */
  function scheduleNextAutoCheckin(): void {
    clearAutoCheckinTimer();
    if (disposed || !options.state().autoCheckin) return;
    autoCheckinTimer = setTimer(() => {
      autoCheckinTimer = undefined;
      void runAutoCheckin()
        .catch((error: unknown) => {
          options.warn(`自动签到失败：${error instanceof Error ? error.message : String(error)}`);
        })
        .finally(() => {
          try {
            scheduleNextAutoCheckin();
          } catch (error) {
            options.warn(`自动签到重排失败：${error instanceof Error ? error.message : String(error)}`);
          }
        });
    }, msUntilNextBeijingDay(now()));
    autoCheckinTimer.unref?.();
  }

  /** 状态变化后同步定时器：打开时立即补一次，关闭时清掉。 */
  function syncAutoCheckin(): void {
    if (disposed) return;
    if (!options.state().autoCheckin) {
      clearAutoCheckinTimer();
      return;
    }
    void runAutoCheckin().catch((error: unknown) => {
      options.warn(`自动签到失败：${error instanceof Error ? error.message : String(error)}`);
    });
    scheduleNextAutoCheckin();
  }

  /**
   * 把选中的账号写成一份可迁移的 JSON 文件。
   *
   * 为什么要落文件而不是回给页面：完整的迁移需要令牌，而令牌不能进浏览器。
   * 返回值只有路径；页面显示的预览是脱敏的那份。
   *
   * @param accounts - 要导出的账号。
   * @returns 文件的绝对路径。
   */
  async function writeExport(accounts: readonly StoredAccount[]): Promise<string> {
    const dir = join(options.vault.rootDir(), 'exports');
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const path = join(dir, `raccoon-accounts-${String(now())}.json`);
    const body = {
      version: 1,
      exportedAtMs: now(),
      accounts: accounts.map((account) => ({
        id: account.id,
        nickname: account.nickname ?? null,
        identity: account.identity ?? null,
        orgName: account.orgName ?? null,
        source: account.source,
        expiresAtMs: account.expiresAtMs,
        accessToken: account.accessToken,
        refreshToken: account.refreshToken,
      })),
    };
    await writeFile(path, `${JSON.stringify(body, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
    return path;
  }

  /**
   * 把一段 JSON 里的账号导入仓库。
   *
   * 只接受**带令牌**的记录：脱敏导出（只有昵称与到期时间）无法回灌 —— 换台机器
   * 要恢复登录只能重新登录，这一点在 CONTRACT 里写明，不让用户以为导出是备份。
   *
   * @param text - 用户粘贴的 JSON。
   * @returns 导入与跳过的条数。
   */
  async function importAccounts(text: string): Promise<{ imported: number; skipped: number }> {
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      throw actionError('bad-request', '粘贴的内容不是合法 JSON');
    }
    if (parsed === null || typeof parsed !== 'object') throw actionError('bad-request', '粘贴的内容不是 JSON 对象');
    const list = (parsed as Record<string, unknown>)['accounts'];
    if (!Array.isArray(list)) throw actionError('bad-request', '缺少 accounts 数组');

    let imported = 0;
    let skipped = 0;
    for (const raw of list) {
      if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
        skipped += 1;
        continue;
      }
      const record = raw as Record<string, unknown>;
      const accessToken = typeof record['accessToken'] === 'string' ? record['accessToken'].trim() : '';
      const refreshToken = typeof record['refreshToken'] === 'string' ? record['refreshToken'].trim() : '';
      if (accessToken === '') {
        // 脱敏记录只有展示字段：不计入错误，但要如实告诉用户「跳过了」。
        skipped += 1;
        continue;
      }
      const facts = decodeJwtFacts(accessToken);
      const refreshFacts = refreshToken === '' ? {} : decodeJwtFacts(refreshToken);
      const key = facts.accountKey ?? refreshFacts.accountKey ?? accessToken;
      const sourceRaw = record['source'];
      const source: StoredAccount['source'] =
        sourceRaw === 'web' || sourceRaw === 'qr' || sourceRaw === 'desktop' || sourceRaw === 'import'
          ? sourceRaw
          : 'import';
      const nicknameRaw = record['nickname'];
      await options.vault.save({
        schemaVersion: 1,
        id: accountIdFor(key),
        accountKey: key,
        accessToken,
        refreshToken,
        expiresAtMs: facts.expiresAtMs ?? 0,
        refreshExpiresAtMs: refreshFacts.expiresAtMs ?? 0,
        source,
        savedAtMs: now(),
        ...(typeof nicknameRaw === 'string' && nicknameRaw !== '' ? { nickname: nicknameRaw } : {}),
      });
      imported += 1;
    }
    if (imported === 0) {
      throw actionError('bad-request', '没有可导入的账号：粘贴的记录里没有访问令牌（脱敏导出不能回灌）');
    }
    return { imported, skipped };
  }
}
/** 版本号（诊断页与启动日志用）。 */
export const RUNTIME_VERSION = VERSION;

/** 目录解析入口再导出：测试与 `index.ts` 共用同一份实现，避免两份解析。 */
export { parseCatalog };
