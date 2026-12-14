/**
 * 模型目录：解析、兜底、以及「上游标签不可信」的覆盖表。
 *
 * 上游 `GET /llm/v2/model_catalog` 返回 `{code, data:{categories:[{models:[…]}]}}`。
 * 目录是模型选择器唯一的真源，所以解析必须**宽进严出**：字段缺失用保守默认，
 * 结构完全不对才抛错 —— 空目录会让选择器整组消失。
 *
 * @module dsh-connect-raccoon/protocol/catalog
 */

import { RaccoonError } from './errors.ts';
import type { EffortProbeResult } from './effort.ts';

/** 一条模型目录条目。 */
export interface CatalogModel {
  /** 发请求用的 model id（`model_name`，缺则 `name`）。 */
  id: string;
  /** 给人看的名字。 */
  name: string;
  description?: string;
  /** 能否读图；按 {@link MEASURED_VISION} 与 `tags` 共同判定。 */
  vision: boolean;
  /** 上下文窗口（token）。 */
  contextWindow: number;
  /** 单次输出上限（token）。 */
  maxTokens: number;
  /**
   * 计费倍率展示串，例如 `x0.00`；拿不到为空串。
   *
   * 上游以**数字**下发：折后实际倍率 `billing_effective_multiplier` 优先，
   * 原价倍率 `billing_multiplier` 兜底（协议 §4.2）。
   */
  multiplier: string;
  /**
   * 促销文案；没有进行中的活动时缺省。
   *
   * 协议 §4.2 的 isRateUnknown 把「倍率、折后倍率、促销明细、促销文案」四者
   * 全无才算「未知价格」，且要求在展示层按时间窗重新推导。本插件在解析期做
   * 保守收敛（见 {@link promoOf} 的说明），界面侧的近似判据是
   * `multiplier === '' && promo === undefined`：没有保留 `billing_discounts`
   * 明细，纯按明细推导的判据待有需求时再补。
   */
  promo?: string;
  /**
   * 是否提供思考档位控件。
   *
   * 上游目录**没有**思考强度的结构化声明，`reasoning` 标签也不可作依据
   * （协议 §5.3），所以这个开关只能由用户显式触发的探测来设置：探测判为
   * `validating` 且至少接受一个档位时为 true，其余（未探测、non-validating、
   * unknown）为 false —— 宁可没有档位控件，也不给看起来能用、实际被忽略的选项。
   */
  reasoning: boolean;
  /**
   * 探测确认接受的思考档位（validating 时非空，如 `['low','high']`）。
   *
   * 空数组有两种含义：尚未探测，或探测结论不支持任何档位。adapter 据此装配
   * 档位映射；界面结合 {@link effortValidation} 区分「未探测」与「不支持」。
   */
  effortLevels: string[];
  /**
   * 探测给出的验证结论；未探测或 unknown 时缺省。
   *
   * 与 `effortLevels` 配合区分三态：`validating`（支持档位，档位列表非空或
   * 为空表示校验但不提供任何档）、`non-validating`（网关不校验该字段，
   * 探测结论无假阳性但也没有档位控件）、缺省（尚未探测）。界面据此展示，
   * 避免把「不校验」误显示成「未探测」。
   */
  effortValidation?: 'validating' | 'non-validating';
  /**
   * 上游把它标记为不可见（`visible: false`）。
   *
   * 这类模型**实测能正常对话且照常计费**（2026-11-10 核对：`raccoon-*` 系列
   * 全部返回 200 并生成真实回复，`billing_category` 是 `normal`）。
   * 上游却在目录里给了 `visible: false` —— 它们像未公开的测试通道：
   * 能用，但随时可能改名或下线。
   *
   * 因此**默认不展示**（用户不该在日常使用里撞上一个明天就消失的模型），
   * 但保留在目录里，由设置项 `showHiddenModels` 决定要不要露出来。
   */
  hidden: boolean;
}

/** 目录快照。 */
export interface Catalog {
  models: CatalogModel[];
  fetchedAtMs: number;
  source: 'live' | 'saved' | 'fallback';
}

/** 目录里没有 `params` 时的保守默认：宁可少宣称，也不要假装 1M 窗口。 */
const DEFAULT_CONTEXT_WINDOW = 131_072;
/** 见 {@link DEFAULT_CONTEXT_WINDOW}。 */
const DEFAULT_MAX_TOKENS = 8_192;

/**
 * 实测能读图的模型 id（前缀匹配）。
 *
 * 上游目录里唯一的能力信号是 `tags` 里的 `vision`，而实测它**两个方向都错过**：
 * 有标签却把图片直接丢掉（模型回「我看不到这张图片」，比拒绝更难发现），
 * 没标签却真的能读图。所以以实测为准，`tags` 只作为未知模型的线索。
 * 新上架的 id 不在表里时按 `tags` 判，用户可在卡片里手工纠正。
 */
export const MEASURED_VISION: readonly string[] = Object.freeze([
  'sensenova-6.8-flash-lite',
  'kimi-k3',
  'glm-5-3-flash',
  'deepseek-v4.1-flash',
]);

/** 实测**不能**读图但打了 `vision` 标签的模型 id。优先级高于 {@link MEASURED_VISION}。 */
export const MEASURED_TEXT_ONLY: readonly string[] = Object.freeze(['glm-5-3']);

/**
 * 静态兜底目录。
 *
 * 目录请求全失败时也要能注册出模型，否则「刚装好还没登录」的用户会看到
 * 选择器里一个模型都没有，而那个空选择器不会自己变好。字段值是**保守估计**，
 * 名字里带「兜底」提示，避免被当成上游的真实声明。
 */
export const FALLBACK_CATALOG: readonly CatalogModel[] = Object.freeze([
  {
    id: 'sensenova-6.8-flash-lite',
    name: 'SenseNova-6.8-Flash-Lite',
    description: '兜底目录条目：登录后会被上游目录替换',
    vision: true,
    contextWindow: 131_072,
    maxTokens: 8_192,
    multiplier: '',
    reasoning: false,
    effortLevels: [],
    hidden: false,
  },
  {
    id: 'kimi-k3',
    name: 'Kimi-K3',
    description: '兜底目录条目：登录后会被上游目录替换',
    vision: true,
    contextWindow: 262_144,
    maxTokens: 8_192,
    multiplier: '',
    reasoning: false,
    effortLevels: [],
    hidden: false,
  },
  {
    id: 'deepseek-v4.1-flash',
    name: 'DeepSeek-V4.1-Flash',
    description: '兜底目录条目：登录后会被上游目录替换',
    vision: true,
    contextWindow: 131_072,
    maxTokens: 8_192,
    multiplier: '',
    reasoning: false,
    effortLevels: [],
    hidden: false,
  },
] as CatalogModel[]);

/** 从任意值里取字符串。 */
function str(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined;
}

/** 从任意值里取正整数。 */
function posInt(value: unknown): number | undefined {
  const number = typeof value === 'number' ? value : typeof value === 'string' ? Number(value) : NaN;
  return Number.isFinite(number) && number > 0 ? Math.floor(number) : undefined;
}

/**
 * 从任意值里取非负数字（倍率字段上游以数字下发，也兼容数字串）。
 *
 * 空串/空白串视为「没有这个字段」——`Number('')` 是 0，不能把它当成倍率 0。
 */
function nonNegativeNumber(value: unknown): number | undefined {
  if (typeof value === 'number') return Number.isFinite(value) && value >= 0 ? value : undefined;
  if (typeof value === 'string' && value.trim() !== '') {
    const number = Number(value);
    return Number.isFinite(number) && number >= 0 ? number : undefined;
  }
  return undefined;
}

/** 把倍率数值拼成展示串，与 CONTRACT §二 的 `x0.00` 形状一致。 */
function formatMultiplier(value: number): string {
  // 过小的非零值保留原精度，避免 toFixed(2) 把它显示成 x0.00（免费）。
  if (value !== 0 && Number(value.toFixed(2)) === 0) return `x${String(value)}`;
  return `x${value.toFixed(2)}`;
}

/** 取一个对象。 */
function obj(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

/**
 * 归一化模型 id 以便比对。
 *
 * 上游同一族模型的写法不统一：`sn-sensenova-6-8-flash` 用连字符、
 * 目录表里写 `sensenova-6.8-flash-lite` 用点。归一把 `.`/`_` 折成 `-`，
 * 并剥掉已知的渠道前缀，之后才谈「是不是同一个模型」。
 *
 * @param id - 上游 model_name。
 * @returns 归一后的 id。
 */
function normalizeModelId(id: string): string {
  return id
    .toLowerCase()
    .replace(/[._]/g, '-')
    .replace(/^sn-/, '')
    .replace(/^raccoon-/, '');
}

/**
 * 精确匹配（归一后完全相等）。
 *
 * **拒绝表必须用它**：`glm-5-3` 与 `glm-5-3-flash` 是两个模型，
 * 前者实测不能读图、后者实测能。用「包含」或「前缀」判，
 * `glm-5-3-flash` 会被 `glm-5-3` 一起否掉 —— 一个能用的功能被静默关掉。
 *
 * @param id - 上游 model_name。
 * @param table - 实测表。
 * @returns 命中为 true。
 */
function matchesExactly(id: string, table: readonly string[]): boolean {
  const normalized = normalizeModelId(id);
  return table.some((entry) => normalizeModelId(entry) === normalized);
}

/**
 * 前缀匹配（归一后相等，或 id 以 `entry-` 开头）。
 *
 * **允许表用得着它**：上游常给同一族模型加日期/版本后缀
 * （`sn-deepseek-v4-1-flash-1017` 对应表里的 `deepseek-v4.1-flash`）。
 * 允许表宽松一点是安全的 —— 真正决定要不要接受图片的是拒绝表。
 *
 * @param id - 上游 model_name。
 * @param table - 实测表。
 * @returns 命中为 true。
 */
function matchesPrefix(id: string, table: readonly string[]): boolean {
  const normalized = normalizeModelId(id);
  return table.some((entry) => {
    const candidate = normalizeModelId(entry);
    return normalized === candidate || normalized.startsWith(`${candidate}-`);
  });
}

/** 按实测表 + `tags` 判定识图能力。 */
export function decideVision(id: string, tags: readonly string[]): boolean {
  // 拒绝表精确：误伤会关掉一个真能用的功能，而且用户看不出来为什么。
  if (matchesExactly(id, MEASURED_TEXT_ONLY)) return false;
  // 允许表可前缀：上游的日期/版本后缀不影响同族结论。
  if (matchesPrefix(id, MEASURED_VISION)) return true;
  return tags.some((tag) => tag.toLowerCase() === 'vision');
}

/**
 * 把一条目录行的倍率字段拼成展示串。
 *
 * 协议 §4.2 的倍率算法：上游以**数字**下发倍率，折后实际倍率
 * `billing_effective_multiplier`（≥0）优先，原价倍率 `billing_multiplier`
 * 兜底。负数/非数字视为没有该字段，继续向下回退。
 */
function multiplierOf(row: Record<string, unknown>): string {
  const effective = nonNegativeNumber(row['billing_effective_multiplier']);
  if (effective !== undefined) return formatMultiplier(effective);
  const base = nonNegativeNumber(row['billing_multiplier']);
  if (base !== undefined) return formatMultiplier(base);
  // 兜底：个别上游形态把倍率写成字符串，或塞进 billing 子对象。
  const billing = obj(row['billing']);
  const nested = billing === undefined ? undefined : nonNegativeNumber(billing['multiplier']);
  if (nested !== undefined) return formatMultiplier(nested);
  const direct = str(row['billing_multiplier']) ?? str(row['multiplier'])
    ?? (billing === undefined ? undefined : str(billing['multiplier']));
  if (direct !== undefined) {
    // 数字串与数字走同一归一化：否则同值不同形（'0.755' 出 x0.755、0.755 出 x0.76）。
    const asNumber = Number(direct);
    if (Number.isFinite(asNumber) && asNumber >= 0) return formatMultiplier(asNumber);
    return direct.startsWith('x') ? direct : `x${direct}`;
  }
  return '';
}

/** 取 `billing_discounts` 里的条目对象（非对象条目直接忽略）。 */
function discountEntries(row: Record<string, unknown>): Record<string, unknown>[] {
  const list = row['billing_discounts'];
  if (!Array.isArray(list)) return [];
  return list.map((entry) => obj(entry)).filter((entry): entry is Record<string, unknown> => entry !== undefined);
}

/**
 * 取促销文案。上游字段是 `billing_status_note`（协议 §4.2，如「限时折扣」）。
 *
 * 促销带时间窗，而目录一次抓取要展示数小时：`billing_status_note` 可能是过期
 * 促销的残留（协议 §4.2 的 isRateUnknown 正是这种形态）。上游用
 * `billing_discounts[].active` 声明进行中的折扣，所以明细存在、却没有任何
 * active 条目时不取 note —— 否则会挂一个没有对应折扣的徽章。参考实现 CONNECT
 * 是把明细保留到展示层按 now 重新推导（PROTOCOL.md:705），这里在解析期做保守
 * 收敛。明细缺省或为空数组时没有可对照的依据，note 是唯一信号，照取。
 */
function promoOf(row: Record<string, unknown>): string | undefined {
  const discounts = discountEntries(row);
  if (discounts.length > 0 && !discounts.some((entry) => entry['active'] === true)) return undefined;
  const direct = str(row['billing_status_note'])
    ?? str(row['promotion']) ?? str(row['promo_label']) ?? str(row['discount_label']);
  if (direct !== undefined) return direct;
  const promo = obj(row['promotion_info']);
  return promo === undefined ? undefined : str(promo['label']) ?? str(promo['title']);
}

/** 解析一条目录行；缺 id 的行返回 `undefined`。 */
function parseRow(raw: unknown): CatalogModel | undefined {
  const row = obj(raw);
  if (row === undefined) return undefined;
  const id = str(row['model_name']) ?? str(row['name']);
  if (id === undefined) return undefined;
  // 不再丢弃：`visible:false` 的模型实测可用（见 CatalogModel.hidden 的说明），
  // 丢弃等于替用户决定「你不该用」，而用户可能正是要那个通道。
  const hidden = row['visible'] === false;
  const tags = Array.isArray(row['tags'])
    ? row['tags'].filter((tag): tag is string => typeof tag === 'string')
    : [];
  const params = obj(row['params']) ?? {};
  const promo = promoOf(row);
  const description = str(row['display_description']) ?? str(row['description']);
  return {
    id,
    name: str(row['display_name']) ?? str(row['name']) ?? id,
    ...(description === undefined ? {} : { description }),
    vision: decideVision(id, tags),
    contextWindow: posInt(params['context_window']) ?? posInt(row['context_window']) ?? DEFAULT_CONTEXT_WINDOW,
    maxTokens: posInt(params['max_tokens']) ?? posInt(row['max_tokens']) ?? DEFAULT_MAX_TOKENS,
    multiplier: multiplierOf(row),
    ...(promo === undefined ? {} : { promo }),
    reasoning: false,
    effortLevels: [],
    hidden,
  };
}

/**
 * 解析 `GET /model_catalog` 的响应。
 *
 * @param payload - 已解析的响应体。
 * @param now - 抓取时间（测试注入）。
 * @returns 目录快照；同名模型第一个生效。
 * @throws {RaccoonError} 结构完全不是目录（`invalid-response`）或目录为空。
 */
export function parseCatalog(payload: unknown, now: number = Date.now()): Catalog {
  const root = obj(payload);
  if (root === undefined) {
    throw new RaccoonError({ code: 'invalid-response', message: '小浣熊模型目录不是 JSON 对象' });
  }
  // 业务错误也可能以 HTTP 200 回来：`code` 不是 0 / 'OK' 时先按错误处理。
  const code = root['code'];
  if (typeof code === 'number' && code !== 0) {
    throw new RaccoonError({
      code: 'invalid-response',
      message: str(root['message']) ?? `小浣熊模型目录返回 code=${String(code)}`,
      upstreamCode: code,
    });
  }
  if (typeof code === 'string' && code !== 'OK' && code !== 'ok') {
    throw new RaccoonError({
      code: 'invalid-response',
      message: str(root['message']) ?? `小浣熊模型目录返回 code=${code}`,
      upstreamCode: code,
    });
  }

  const data = obj(root['data']) ?? root;
  const categories = Array.isArray(data['categories']) ? data['categories'] : [];
  const models: CatalogModel[] = [];
  const seen = new Set<string>();
  for (const category of categories) {
    const rows = obj(category)?.['models'];
    if (!Array.isArray(rows)) continue;
    for (const raw of rows) {
      const model = parseRow(raw);
      if (model === undefined || seen.has(model.id)) continue;
      seen.add(model.id);
      models.push(model);
    }
  }
  if (models.length === 0) {
    throw new RaccoonError({ code: 'invalid-response', message: '小浣熊返回的模型目录为空' });
  }
  return { models, fetchedAtMs: now, source: 'live' };
}

/**
 * 把一次思考强度探测结论应用到一条目录行。
 *
 * `validating` 且至少接受一个档位 → 打开档位控件并记录档位；其余形态
 * （non-validating、unknown）一律不提供档位 —— 探测花积分，结论是实测的，
 * 不凭经验补档位。
 *
 * @param model - 目录行。
 * @param result - 探测结论。
 * @returns 应用后的新目录行（不改输入）。
 */
export function applyEffortProbe(model: CatalogModel, result: EffortProbeResult): CatalogModel {
  if (result.validation !== 'validating' || result.efforts.length === 0) {
    // unknown 不写 validation（保持「未探测」的缺省）；non-validating 与
    // validating 但零档位都写结论，界面才能区分「不校验」与「未探测」。
    if (result.validation === 'unknown') {
      // 必须显式丢弃：模型此前可能带过 validating 结论，缓存过期重探撞上暂态
      // unknown 时，若展开保留旧 effortValidation，界面会把「未测出」显示成
      // 「无可用档位」，与真相（本轮没测出）相悖。
      const { effortValidation: _stale, ...rest } = model;
      return { ...rest, reasoning: false, effortLevels: [] };
    }
    return { ...model, reasoning: false, effortLevels: [], effortValidation: result.validation };
  }
  return { ...model, reasoning: true, effortLevels: [...result.efforts], effortValidation: 'validating' };
}

/**
 * 按禁用名单与「是否展示隐藏模型」过滤目录。
 *
 * 过滤发生在出口：选择器读不到就不会出现。两个条件相互独立 ——
 * 用户勾掉的模型即便上游可见也不给；上游隐藏的模型除非用户明确开启否则不给。
 *
 * @param models - 完整目录。
 * @param disabled - 用户勾掉的模型 id。
 * @param options.showHidden - 是否连上游标记为不可见的模型一起给出。
 * @returns 该给选择器的模型列表。
 */
export function visibleModels(
  models: readonly CatalogModel[],
  disabled: readonly string[],
  options: { showHidden?: boolean } = {},
): CatalogModel[] {
  const off = new Set(disabled);
  const showHidden = options.showHidden === true;
  return models.filter((model) => (showHidden || !model.hidden) && !off.has(model.id));
}
