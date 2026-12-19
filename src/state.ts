/**
 * 插件自己的状态文件：界面偏好与账号池开关。
 *
 * 为什么不用 DSH 的 settings：这些是「点一下立即生效、不经过保存」的开关。
 * 写进 settings 意味着每次改都要过一遍「改配置 → 重载插件」。所以它们落在
 * 一个自己的 JSON 文件里，读写都只碰它。
 *
 * 位置：`$DSH_HOME/dsh-connect-raccoon-state.json`；写盘走「临时文件 + rename」，
 * 读到坏 JSON 会被当成默认值（那不会有害，但读到半个 JSON 会让用户以为设置全丢了）。
 *
 * @module dsh-connect-raccoon/state
 */

import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { EFFORT_LEVELS, STATE_FILENAME } from './constants.ts';

/** 状态刷新间隔的五档（1 / 5 / 10 / 30 / 60 分钟）。 */
export const POLL_INTERVAL_CHOICES: readonly number[] = Object.freeze([
  60_000,
  300_000,
  600_000,
  1_800_000,
  3_600_000,
]);

/** 持久化签到结果的最大条数；超出的整份判为损坏（真实账号数远小于这个量级）。 */
export const MAX_PERSISTED_RESULTS = 500;
/** 持久化字符串字段的最大长度（accountId / message / outcome / code / retry）。 */
export const MAX_PERSISTED_STRING = 2048;

/** 签到结果的合法取值（与 host/status 的 CheckinOutcome 同源；这里手写一份避免循环依赖）。 */
export const CHECKIN_OUTCOMES = ['claimed', 'already', 'captcha-required', 'failed', 'unsupported', 'cancelled'] as const;

// 注意：这里是一份**手工副本**，与 host/status.ts 的 CheckinOutcome / retry 没有
// 类型层面的绑定（status.ts 依赖 state.ts 的 PluginState，反向引用会成环）。
// 漂移风险由 test/state.test.ts 的契约测试兜底：它断言这两个数组的字面量内容。
// 改任何一边都必须同步改另一边，否则状态文件里的合法结果会被当成脏数据丢掉。
/** 一条持久化的签到结果。 */
export type PersistedCheckinOutcome = (typeof CHECKIN_OUTCOMES)[number];
/** 重试建议的合法取值。 */
export const CHECKIN_RETRIES = ['captcha', 'prepare'] as const;
export type PersistedCheckinRetry = (typeof CHECKIN_RETRIES)[number];
/**
 * 一条持久化的签到结果（与 host/status 的 CheckinResult 同形）。
 *
 * `outcome` / `retry` 用字面量联合而不是裸 string：状态文件可被手改，
 * 不收敛的话非法值会一路流进 status 文档，页面虽然能兜底显示，但类型契约已被破坏。
 */
export interface PersistedCheckinResult {
  accountId: string;
  outcome: PersistedCheckinOutcome;
  message: string;
  code?: string | null;
  retry?: PersistedCheckinRetry | null;
  grantedPoints?: number;
  availablePoints?: number;
}

/** 最近一次批量签到的持久化快照。 */
export interface PersistedCheckin {
  lastRunAtMs: number;
  results: PersistedCheckinResult[];
  source: 'auto' | 'manual';
}

/** 插件状态。 */
export interface PluginState {
  schemaVersion: 1;
  /**
   * 被用户关掉的模型 id。
   *
   * 存禁用名单而不是启用名单：上游随时上下架模型，启用名单会让新上架的模型
   * 默认不可见，用户得先知道它存在才可能勾上。
   */
  disabledModels: string[];
  /** 账号池总开关：开着时由池挑账号并在失败时换号。**默认关**（会改变哪份额度被消耗）。 */
  accountPoolEnabled: boolean;
  /**
   * 参与池的账号 id。
   *
   * 与 {@link accountPoolEnabled} 分工明确：那个开关管「要不要自动挑」，
   * 这张名单管「哪些账号有资格被挑中」。空数组合法的含义是「一个都没勾」，
   * 不是「全都勾」—— 后者会让用户取消全部之后反而全被启用。
   */
  enabledAccounts: string[];
  /** 输入框左侧的积分读数。 */
  composerPill: boolean;
  /** 状态刷新间隔；只能是 {@link POLL_INTERVAL_CHOICES} 之一。 */
  pollIntervalMs: number;
  /**
   * 每天自动签到（**默认关**：这是会自动改变账号状态的写操作）。
   *
   * 打开后宿主每天（北京时间）为可签到账号跑一次，结果写入诊断页；
   * 同一天最多一次，日期记在 {@link lastAutoCheckinDay}。
   */
  autoCheckin: boolean;
  /** 自动签到最近完成的北京时间日期（`YYYY-MM-DD`）；空串表示还没跑过。 */
  lastAutoCheckinDay: string;
  /**
   * 最近一次批量签到的结果（含来源与时间）。
   *
   * **必须持久化**：宿主自动签到只调 `prepare` 拿到 `captcha-required`，真正到账靠
   * 页面里的自动补领。而补领需要读到「这是 auto 来源的一批结果」才知道要动手 ——
   * 如果这份结果只存在内存里，DSH 一重启（或插件重载）就没了，页面永远不会补领，
   * 而 `lastAutoCheckinDay` 已经写成今天，当天也不会再跑：表现为「自动签到完全不生效」。
   *
   * `null` 表示从未有过签到批次（旧状态文件或全新安装）。
   */
  lastCheckin: PersistedCheckin | null;
  /**
   * 是否在模型列表里展示上游标记为不可见的模型。
   *
   * **默认关**：那些模型（`raccoon-*` 系列）实测能正常对话、照常扣积分，
   * 但上游给了 `visible:false` —— 随时可能改名或下线。日常使用不该被这种
   * 不稳定的模型干扰；需要试的人自己打开，并知道它可能明天就没了。
   */
  showHiddenModels: boolean;
  /**
   * 手动勾选的思考档位：模型 id → 要展示的档位。
   *
   * 上游网关不校验 `reasoning_effort`（哨兵值也返回 200，见 PROTOCOL §5.3），
   * 所以「这个模型支持哪些档位」无法实测得出；这里只表达用户想让模型选择器
   * 显示哪些档位。空对象 = 所有模型都不提供档位控件（默认）。
   */
  effortLevelsByModel: Record<string, string[]>;
}

/** 当前状态格式版本；升版必须提供相邻迁移，见 {@link normalizeState}。 */
export const STATE_SCHEMA_VERSION = 1;

/**
 * 缺省状态的一份可安全修改的副本。
 *
 * 不要直接用 `{ ...DEFAULT_STATE }`：那只是浅拷贝，数组与档位表仍与冻结的
 * DEFAULT_STATE 共享，调用方 push 一下就会改脏全局默认值。本函数把三个容器
 * 全部新建，回落路径一律用它。
 *
 * @returns 新的默认状态（容器都是新建的）。
 */
export function defaultState(): PluginState {
  return {
    ...DEFAULT_STATE,
    disabledModels: [],
    enabledAccounts: [],
    effortLevelsByModel: {},
    lastCheckin: null,
  };
}

/** 缺省状态。 */
export const DEFAULT_STATE: PluginState = Object.freeze({
  schemaVersion: STATE_SCHEMA_VERSION,
  disabledModels: [],
  accountPoolEnabled: false,
  enabledAccounts: [],
  composerPill: true,
  pollIntervalMs: 60_000,
  autoCheckin: false,
  lastAutoCheckinDay: '',
  lastCheckin: null,
  showHiddenModels: false,
  effortLevelsByModel: {},
}) as PluginState;

/** 状态文件路径。 */
function statePath(home: string): string {
  return join(home, STATE_FILENAME);
}

/** 解析 DSH home：`$DSH_HOME` 优先，否则 `~/.dsh`。 */
export function dshHome(env: NodeJS.ProcessEnv = process.env): string {
  const configured = env['DSH_HOME'];
  return typeof configured === 'string' && configured.trim() !== ''
    ? configured.trim()
    : join(homedir(), '.dsh');
}

/**
 * 收敛「模型 id → 思考档位」这张表。
 *
 * 只保留认识的档位并按 {@link EFFORT_LEVELS} 的固定顺序去重；空数组的条目直接丢掉
 * （空数组与「没有条目」语义相同，留着只会让状态文件越来越脏）。
 * 页面和配置文件都可能写坏这张表，所以收敛放在唯一的状态入口，而不是每个调用方。
 *
 * @param raw - 任意输入。
 * @returns 可安全使用的表。
 */
export function normalizeEffortLevelsByModel(raw: unknown): Record<string, string[]> {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out: Record<string, string[]> = {};
  for (const [id, value] of Object.entries(raw as Record<string, unknown>)) {
    // `out['__proto__'] = …` 是原型赋值而不是写属性：JSON 里一个 __proto__ 键
    // 就能把返回对象的原型改成数组，后续 `selection['length']` 拿到继承值，
    // 目录投影的 `requested.includes(...)` 直接抛错。这三个键不可能是真实
    // 模型 id，丢掉最省事。
    if (id === '' || id === '__proto__' || id === 'constructor' || id === 'prototype') continue;
    if (!Array.isArray(value)) continue;
    const levels = EFFORT_LEVELS.filter((level) => value.includes(level));
    if (levels.length > 0) out[id] = [...levels];
  }
  return out;
}

/**
 * 收敛持久化的签到快照。
 *
 * 两级策略，别把两者混为一谈：
 * ① **顶层**（lastRunAtMs / source / results 形状）不合法 → 整份丢掉返回 `null`。
 *    半份快照会让页面误判「这批已处理完」，比没有更糟。
 * ② **单条结果**不合法 → 只跳过那一条。一条脏数据不该让其余账号已领到的结论消失。
 *
 * 另有硬上限（{@link MAX_PERSISTED_RESULTS} 与 {@link MAX_PERSISTED_STRING}）：
 * 状态文件可被手改或损坏，无上限的复制会被每次写盘放大。
 *
 * @param raw - 状态文件里的任意值。
 * @returns 可安全使用的快照；顶层不合法时为 `null`。
 */
export function normalizeLastCheckin(raw: unknown): PersistedCheckin | null {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const record = raw as Record<string, unknown>;
  const lastRunAtMs = record['lastRunAtMs'];
  if (typeof lastRunAtMs !== 'number' || !Number.isFinite(lastRunAtMs) || lastRunAtMs <= 0) return null;
  const source = record['source'];
  if (source !== 'auto' && source !== 'manual') return null;
  const rawResults = record['results'];
  if (!Array.isArray(rawResults)) return null;
  // 超长数组整份判坏：状态文件可被手改，无上限的复制会被每次写盘放大。
  if (rawResults.length > MAX_PERSISTED_RESULTS) return null;
  const short = (value: unknown): string | undefined =>
    typeof value === 'string' && value !== '' && value.length <= MAX_PERSISTED_STRING ? value : undefined;
  // 与 state.ts 里 effortLevelsByModel 的处理保持一致：保留键不能当映射键。
  // 这里虽然只进数组/Map 不做原型赋值，但状态文件可被手改，统一挡掉更省事。
  const RESERVED_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
  const accountIdOf = (value: unknown): string | undefined => {
    const id = short(value);
    if (id === undefined || RESERVED_KEYS.has(id)) return undefined;
    return id;
  };
  const results: PersistedCheckinResult[] = [];
  for (const item of rawResults) {
    if (item === null || typeof item !== 'object' || Array.isArray(item)) continue;
    const row = item as Record<string, unknown>;
    const accountId = accountIdOf(row['accountId']);
    const rawOutcome = short(row['outcome']);
    if (accountId === undefined || rawOutcome === undefined) continue;
    // 只接受已知取值：未知 outcome 会让页面无法分类显示，也让 restoreCheckin 的
    // 类型断言变成谎言。丢弃这一条比带着非法值流进 status 文档安全。
    const outcome = (CHECKIN_OUTCOMES as readonly string[]).includes(rawOutcome)
      ? (rawOutcome as PersistedCheckinOutcome)
      : undefined;
    if (outcome === undefined) continue;
    const rawMessage = row['message'];
    const message =
      typeof rawMessage === 'string' && rawMessage.length <= MAX_PERSISTED_STRING ? rawMessage : '';
    const result: PersistedCheckinResult = { accountId, outcome, message };
    if (typeof row['code'] === 'string' || row['code'] === null) {
      const code = row['code'];
      if (code === null || code.length <= MAX_PERSISTED_STRING) result.code = code;
    }
    if (typeof row['retry'] === 'string' || row['retry'] === null) {
      const retry = row['retry'];
      if (retry === null) result.retry = null;
      else if ((CHECKIN_RETRIES as readonly string[]).includes(retry)) {
        result.retry = retry as PersistedCheckinRetry;
      }
    }
    if (typeof row['grantedPoints'] === 'number' && Number.isFinite(row['grantedPoints'])) {
      result.grantedPoints = row['grantedPoints'];
    }
    if (typeof row['availablePoints'] === 'number' && Number.isFinite(row['availablePoints'])) {
      result.availablePoints = row['availablePoints'];
    }
    results.push(result);
  }
  return { lastRunAtMs, results, source };
}

/**
 * 把任意输入收敛成合法状态；非法字段回落到默认值而不是抛错。
 *
 * **未来版本一律拒绝**：读到 `schemaVersion` 比当前大时返回默认值，而不是
 * 按当前格式解释。原因：新版本可能给同一个字段换了语义（`pollIntervalMs`
 * 从毫秒变秒、`enabledAccounts` 从 id 变 key），按旧格式读会得到「语法合法、
 * 语义错误」的状态并原样写回，把用户真正的设置覆盖掉。回落到默认值只丢设置，
 * 不会写坏数据。
 *
 * @param raw - 从磁盘读到的任意值。
 * @returns 可安全使用的状态。
 */
export function normalizeState(raw: unknown): PluginState {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return defaultState();
  const record = raw as Record<string, unknown>;
  const version = record['schemaVersion'];
  if (typeof version === 'number' && Number.isFinite(version) && version > STATE_SCHEMA_VERSION) {
    // 不打印日志：这一层是纯函数，日志由调用方按需决定。
    return defaultState();
  }
  const strings = (value: unknown): string[] =>
    Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : [];
  const bool = (value: unknown, fallback: boolean): boolean =>
    typeof value === 'boolean' ? value : fallback;
  const poll = typeof record['pollIntervalMs'] === 'number' ? record['pollIntervalMs'] : 0;
  const lastAutoCheckinDay =
    typeof record['lastAutoCheckinDay'] === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(record['lastAutoCheckinDay'])
      ? record['lastAutoCheckinDay']
      : '';
  const lastCheckin = normalizeLastCheckin(record['lastCheckin']);
  return {
    schemaVersion: STATE_SCHEMA_VERSION,
    disabledModels: strings(record['disabledModels']),
    accountPoolEnabled: bool(record['accountPoolEnabled'], DEFAULT_STATE.accountPoolEnabled),
    enabledAccounts: strings(record['enabledAccounts']),
    composerPill: bool(record['composerPill'], DEFAULT_STATE.composerPill),
    pollIntervalMs: POLL_INTERVAL_CHOICES.includes(poll) ? poll : DEFAULT_STATE.pollIntervalMs,
    autoCheckin: bool(record['autoCheckin'], DEFAULT_STATE.autoCheckin),
    lastAutoCheckinDay,
    lastCheckin,
    showHiddenModels: bool(record['showHiddenModels'], DEFAULT_STATE.showHiddenModels),
    effortLevelsByModel: normalizeEffortLevelsByModel(record['effortLevelsByModel']),
  };
}

/** 读状态；文件不存在或内容坏掉都返回默认值（不抛）。 */
export async function readState(options?: { home?: string }): Promise<PluginState> {
  const home = options?.home ?? dshHome();
  try {
    const text = await readFile(statePath(home), 'utf8');
    return normalizeState(JSON.parse(text) as unknown);
  } catch {
    return defaultState();
  }
}

/**
 * 严格读状态：只在「确实没有状态」时回落默认值，其它读错误一律抛出。
 *
 * 给 {@link writeStateNow} 用作合并基准。`readState` 把一切错误都当成「没有状态」，
 * 若拿它当基准，一次瞬时 EACCES/EBUSY（杀软锁文件、跨进程写）就会让下一次写盘把
 * 其余设置整体重置成默认值 —— 那是「用户设置莫名丢了」的典型成因。
 *
 * @param home - DSH home。
 * @returns 当前状态。
 */
async function readStateForMerge(home: string): Promise<PluginState> {
  try {
    const text = await readFile(statePath(home), 'utf8');
    return normalizeState(JSON.parse(text) as unknown);
  } catch (error) {
    // 文件不存在、或内容是坏 JSON：确实没有可用状态，回落默认值。
    if (error !== null && typeof error === 'object' && (error as { code?: unknown }).code === 'ENOENT') {
      return defaultState();
    }
    if (error instanceof SyntaxError) return defaultState();
    // 其余（EACCES / EBUSY / EPERM…）是瞬时或环境问题：宁可让这次写失败，
    // 也不能拿默认值覆盖用户真实的设置。
    throw error;
  }
}

/**
 * 每个 home 一条写队列。
 *
 * 光靠唯一的临时文件名不够：Windows 上两个进程内并发 rename 到同一目标会直接
 * 返回 EPERM（实测 8 并发写有 3 个失败）。而 writeState 是「读-合并-写」，并发还会
 * 互相覆盖对方的字段。串行化同时解决这两件事。
 *
 * 只按 home 建键：实际只有一个（偶尔两个，测试用临时目录），不需要清理。
 */
const writeChains = new Map<string, Promise<unknown>>();

/**
 * 合并写入状态。
 *
 * 返回**合并后**的完整状态：调用方拿它更新内存副本，避免再读一次盘
 * （两次读盘之间的写入会被后一次覆盖）。
 *
 * 同一个 home 的写入串行排队：既避免并发 rename 的 EPERM，也避免「读-合并-写」
 * 互相覆盖对方的字段（签到写盘与设置开关会同时发生）。
 *
 * @param patch - 要改的字段；未提供的保持原值。
 * @param options - 家目录覆盖（测试用）。
 * @returns 写入后的完整状态。
 */
export async function writeState(
  patch: Partial<Omit<PluginState, 'schemaVersion'>>,
  options?: { home?: string },
): Promise<PluginState> {
  const home = options?.home ?? dshHome();
  const previous = writeChains.get(home) ?? Promise.resolve();
  const task = previous.then(
    () => writeStateNow(patch, home),
    () => writeStateNow(patch, home),
  );
  // 链上只留「已 settle」的信号，避免异常把后续写全部拒掉。
  writeChains.set(home, task.then(() => undefined, () => undefined));
  return task;
}

/** 真正的一次读-合并-写；只由 {@link writeState} 在队列里调用。 */
async function writeStateNow(
  patch: Partial<Omit<PluginState, 'schemaVersion'>>,
  home: string,
): Promise<PluginState> {
  const current = await readStateForMerge(home);
  const next = normalizeState({ ...current, ...patch });
  const path = statePath(home);
  await mkdir(dirname(path), { recursive: true });
  // 临时文件名必须唯一：固定用 pid 时，两次并发 writeState（签到写盘与设置开关）
  // 会争用同一个临时文件 —— 后写覆盖先写，先 rename 的落成对方内容，后 rename 的
  // 直接 ENOENT。用 pid + 随机后缀，与 credentials/vault.ts 的做法保持一致。
  const temp = `${path}.${String(process.pid)}.${randomUUID()}.tmp`;
  await writeFile(temp, `${JSON.stringify(next, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
  await rename(temp, path);
  return next;
}
