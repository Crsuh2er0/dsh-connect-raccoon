import test from 'node:test';
import assert from 'node:assert/strict';

import { createRaccoonAdapter, toLlmModelInfos } from '../src/llm/adapter.ts';
import type { CatalogModel } from '../src/protocol/catalog.ts';

/** 一条目录行；未写的字段取保守默认。 */
function model(patch: Partial<CatalogModel> & { id: string }): CatalogModel {
  return {
    id: patch.id,
    name: patch.name ?? patch.id,
    vision: false,
    contextWindow: 131_072,
    maxTokens: 8_192,
    multiplier: '',
    reasoning: false,
    effortLevels: [],
    hidden: false,
    ...patch,
  };
}

test('模型列表：倍率拼进名字（与 dsh-connect-trae 一致），描述只留上下文', () => {
  const [info] = toLlmModelInfos([model({ id: 'kimi-k3', name: 'Kimi-K3', multiplier: 'x0.30', contextWindow: 262_144 })]);
  assert.equal(info?.name, 'Kimi-K3 · x0.30', '选择器只保证渲染 name，倍率必须在名字里');
  assert.equal(info?.description, '262K 上下文', '描述行不该重复倍率');
});

test('模型列表：x0.00 是限免，照常显示，不当成未知', () => {
  const [info] = toLlmModelInfos([model({ id: 'free', name: 'Free', multiplier: 'x0.00' })]);
  assert.equal(info?.name, 'Free · x0.00');
});

test('模型列表：倍率未知时不拼后缀', () => {
  const [info] = toLlmModelInfos([model({ id: 'unknown', name: 'Unknown', multiplier: '' })]);
  assert.equal(info?.name, 'Unknown', '未知倍率不能显示成 x0.00');
});

test('模型列表：促销文案进 badge，不覆盖名字里的倍率', () => {
  const [info] = toLlmModelInfos([model({ id: 'promo', name: 'Promo', multiplier: 'x0.75', promo: '限时折扣' })]);
  assert.equal(info?.name, 'Promo · x0.75');
  assert.deepEqual(info?.badge, { text: '限时折扣', tone: 'info' });
});

test('模型选择器（pi-ai listModels）：名字带倍率，id 保持原样', async () => {
  // 两条路径共用同一个装饰约定：只改 name，路由与匹配继续用 id。
  const made = createRaccoonAdapter({
    catalog: () => [model({ id: 'kimi-k3', name: 'Kimi-K3', multiplier: 'x0.30', contextWindow: 262_144 })],
    baseUrl: () => 'http://127.0.0.1:1',
    token: () => 'test-key',
  });
  const listed = await made.adapter.listModels('raccoon');
  assert.equal(listed[0]?.name, 'Kimi-K3 · x0.30', '选择器的名字也要带倍率');
  assert.equal(listed[0]?.id, 'kimi-k3', 'id 绝不能被装饰：请求与匹配都按 id');
});

test('模型列表：隐藏模型、极小倍率与未知倍率的边界', () => {
  const infos = toLlmModelInfos([
    model({ id: 'hidden', name: 'Hidden', multiplier: 'x1.00', hidden: true }),
    model({ id: 'tiny', name: 'Tiny', multiplier: 'x0.001' }),
    model({ id: 'unknown', name: 'Unknown', multiplier: '' }),
  ]);
  assert.equal(infos[0]?.name, 'Hidden · x1.00', '隐藏模型同样显示倍率（是否展示由别处过滤）');
  assert.equal(infos[1]?.name, 'Tiny · x0.001', '极小非零倍率保留原精度');
  assert.equal(infos[2]?.name, 'Unknown', '未知倍率不拼后缀');
  assert.equal(infos[2]?.description, '131K 上下文', '未知倍率也要保留上下文描述');
});
test('模型选择器：只勾选的档位出现在 reasoning.efforts 里，其余档位被显式置空', async () => {
  const made = createRaccoonAdapter({
    catalog: () => [model({ id: 'glm-5-3', reasoning: true, effortLevels: ['low', 'high'] })],
    baseUrl: () => 'http://127.0.0.1:1',
    token: () => 'test-key',
  });
  const info = await made.adapter.resolveModel('raccoon', 'glm-5-3', new AbortController().signal);
  assert.deepEqual(
    info.reasoning?.efforts.map((effort) => effort.id),
    ['off', 'low', 'high'],
    '未勾选的 minimal/medium/xhigh/max 不能出现在选择器里（off 始终可用）',
  );
});

test('模型选择器：一个档位都没勾 → 不给 reasoning，选择器不出现档位控件', async () => {
  const made = createRaccoonAdapter({
    catalog: () => [model({ id: 'glm-5-3' })],
    baseUrl: () => 'http://127.0.0.1:1',
    token: () => 'test-key',
  });
  const info = await made.adapter.resolveModel('raccoon', 'glm-5-3', new AbortController().signal);
  assert.equal(info.reasoning, undefined, '没有手动档位时不该出现一个「只有 off」的假控件');
});
