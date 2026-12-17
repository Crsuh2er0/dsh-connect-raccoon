/**
 * DSH LLM 接入层：把本地 shim 包成一个 pi-ai provider。
 *
 * 这一层刻意很薄：协议翻译不存在（上游本就是 OpenAI 兼容），真正的工作在
 * `shim/server.ts`（换号）与 `protocol/`（上游契约）。这里只负责三件事：
 * 把目录映射成 pi-ai 的 `Model`；构造 `PiAiAdapterOptions`；每次请求用 shim 的
 * 共享密钥当 apiKey —— 真实的令牌不出宿主进程。
 *
 * @module dsh-connect-raccoon/llm/adapter
 */

import { PiAiAdapter, type PiAiAdapterOptions, type ResolvedPiAiProviderProfile } from '@deepseek-ai/dsh-llm-pi-ai';
import { resolveRetryPolicy, type LlmModelInfo } from '@deepseek-ai/dsh-llm';
import { createProvider, type Model, type Provider, type ThinkingLevelMap } from '@earendil-works/pi-ai';
import { openAICompletionsApi } from '@earendil-works/pi-ai/api/openai-completions.lazy';
import { PROVIDER, REQUEST_IMAGE_BUDGETS, STREAM_IDLE_TIMEOUT_MS } from '../constants.ts';
import { INERT_AUTH } from '../credentials/inert-auth.ts';
import type { CatalogModel } from '../protocol/catalog.ts';

/** 小浣熊按积分计费，没有可得的按 token 单价：报 0（不伪造价格）。 */
const NO_COST = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };

/** provider 展示名。 */
const DISPLAY_NAME = '商汤小浣熊';

/**
 * 模型在 DSH 列表里的展示名。
 *
 * 与 dsh-connect-trae 同一约定：模型选择器只保证渲染 `name`，所以把倍率拼进
 * 名字（`Kimi-K3 · x0.30`），而不是指望描述行被看到。倍率未知时保持原名，
 * 不要显示成「x」或「x0.00」（0 是限免，不是未知）。
 */
function displayNameOf(model: CatalogModel): string {
  return model.multiplier === '' ? model.name : `${model.name} · ${model.multiplier}`;
}

/**
 * 把「用户勾选的档位」翻成 pi-ai 的档位映射。
 *
 * 未勾选的档位必须显式写成 `null` 而不是省略：省略的含义是「沿用 provider 默认」，
 * DSH 的选择器仍会把该档列出来；`null` 才是「这个档位不提供」。`off` 刻意不进映射，
 * 于是「关闭思考」始终可选，且选中它时不发送 `reasoning_effort`。
 *
 * @param levels - 要展示的档位。
 * @returns 覆盖全部档位的映射。
 */
function thinkingLevelMapOf(levels: readonly string[]): ThinkingLevelMap {
  const shown = new Set(levels);
  const at = (level: string): string | null => (shown.has(level) ? level : null);
  return {
    minimal: at('minimal'),
    low: at('low'),
    medium: at('medium'),
    high: at('high'),
    xhigh: at('xhigh'),
    max: at('max'),
  };
}

/** 把一个目录条目变成 pi-ai 的 chat model。 */
function toPiModel(info: CatalogModel, baseUrl: string): Model<'openai-completions'> {
  const effortLevels = info.reasoning ? info.effortLevels : [];
  return {
    id: info.id,
    name: displayNameOf(info),
    api: 'openai-completions',
    provider: PROVIDER,
    baseUrl,
    input: info.vision ? ['text', 'image'] : ['text'],
    cost: NO_COST,
    contextWindow: info.contextWindow,
    maxTokens: info.maxTokens,
    reasoning: effortLevels.length > 0,
    ...(effortLevels.length > 0
      ? {
          thinkingLevelMap: thinkingLevelMapOf(effortLevels),
          compat: { supportsReasoningEffort: true },
        }
      : {}),
  };
}

/** adapter 与目录 / shim 的绑定关系。 */
export interface RaccoonAdapterOptions {
  /** 当前模型目录；每次重建 profile 时读一次。 */
  catalog: () => readonly CatalogModel[];
  /** shim 的 baseURL（不含 `/v1`）。 */
  baseUrl: () => string;
  /** shim 的共享密钥；未启动时为空串（请求会 401，而不是打上游）。 */
  token: () => string;
}

/** 一次装配的结果。 */
export interface RaccoonAdapter {
  adapter: PiAiAdapter;
  /** 目录变化后调用；下一次请求会重建 profiles。 */
  invalidate: () => void;
}

/**
 * 构造 pi-ai provider + PiAiAdapter。
 *
 * @param options - 目录与 shim 身份的读取器。
 * @returns 可直接交给 `ctx.llm.registerAdapter` 的 adapter。
 */
export function createRaccoonAdapter(options: RaccoonAdapterOptions): RaccoonAdapter {
  const modelsBase = (): string => `${options.baseUrl()}/v1`;

  const buildProvider = (): Provider<'openai-completions'> =>
    createProvider({
      id: PROVIDER,
      name: DISPLAY_NAME,
      auth: {
        apiKey: {
          name: '小浣熊（本地 shim）',
          async resolve({ credential }) {
            const key = credential?.key;
            return key === undefined || key.length === 0
              ? undefined
              : { auth: { apiKey: key }, source: DISPLAY_NAME };
          },
        },
      },
      models: options.catalog().map((info) => toPiModel(info, modelsBase())),
      api: openAICompletionsApi(),
    });

  const profileFor = (providerKey: string): ResolvedPiAiProviderProfile => {
    const provider = buildProvider();
    return {
      provider: providerKey,
      displayName: DISPLAY_NAME,
      streamIdleTimeoutMs: STREAM_IDLE_TIMEOUT_MS,
      retryPolicy: resolveRetryPolicy(undefined, 'dsh-connect-raccoon retryPolicy'),
      configuredMaxTokens: new Map<string, number>(),
      modelErrors: new Map<string, string>(),
      ...REQUEST_IMAGE_BUDGETS,
      piProvider: providerKey === PROVIDER ? provider : { ...provider, id: providerKey },
    };
  };

  let profiles = new Map<string, ResolvedPiAiProviderProfile>([[PROVIDER, profileFor(PROVIDER)]]);

  const config: PiAiAdapterOptions = {
    profiles: () => profiles,
    auth: INERT_AUTH,
    resolveApiKey: async () => options.token(),
  };

  const adapter = new PiAiAdapter(config);

  return {
    adapter,
    invalidate: () => {
      // pi-ai 的 provider 模型列表是快照；目录变了必须重建 provider。
      profiles = new Map([[PROVIDER, profileFor(PROVIDER)]]);
    },
  };
}

/**
 * 把目录条目转成 DSH 的 `LlmModelInfo`（模型发现接口要用）。
 *
 * @param models - 目录。
 * @returns DSH 侧的模型描述；`badge` 用上游促销文案。
 */
export function toLlmModelInfos(models: readonly CatalogModel[]): LlmModelInfo[] {
  return models.map((model) => ({
    provider: PROVIDER,
    id: model.id,
    name: displayNameOf(model),
    // 倍率已经在名字里；描述行只留窗口，避免同一行重复两遍「倍率」。
    description: `${String(Math.round(model.contextWindow / 1000))}K 上下文`,
    inputModalities: model.vision ? (['text', 'image'] as const) : (['text'] as const),
    ...(model.promo === undefined ? {} : { badge: { text: model.promo, tone: 'info' as const } }),
  }));
}
