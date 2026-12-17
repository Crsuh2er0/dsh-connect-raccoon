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
  return { ...DEFAULT_STATE, disabledModels: [], enabledAccounts: [], effortLevelsByModel: {} };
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
  return {
    schemaVersion: STATE_SCHEMA_VERSION,
    disabledModels: strings(record['disabledModels']),
    accountPoolEnabled: bool(record['accountPoolEnabled'], DEFAULT_STATE.accountPoolEnabled),
    enabledAccounts: strings(record['enabledAccounts']),
    composerPill: bool(record['composerPill'], DEFAULT_STATE.composerPill),
    pollIntervalMs: POLL_INTERVAL_CHOICES.includes(poll) ? poll : DEFAULT_STATE.pollIntervalMs,
    autoCheckin: bool(record['autoCheckin'], DEFAULT_STATE.autoCheckin),
    lastAutoCheckinDay,
    showHiddenModels: bool(record['showHiddenModels'], DEFAULT_STATE.showHiddenModels),
    effortLevelsByModel: normalizeEffortLevelsByModel(record['effortLevelsByModel']),
  };
}

/** 读状态；文件不存在或读不动都返回默认值（不抛）。 */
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
 * 合并写入状态。
 *
 * 返回**合并后**的完整状态：调用方拿它更新内存副本，避免再读一次盘
 * （两次读盘之间的写入会被后一次覆盖）。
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
  const current = await readState({ home });
  const next = normalizeState({ ...current, ...patch });
  const path = statePath(home);
  await mkdir(dirname(path), { recursive: true });
  const temp = `${path}.${String(process.pid)}.tmp`;
  await writeFile(temp, `${JSON.stringify(next, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
  await rename(temp, path);
  return next;
}
