import test from 'node:test';
import assert from 'node:assert/strict';

import {
  FALLBACK_CATALOG,
  MEASURED_TEXT_ONLY,
  MEASURED_VISION,
  decideVision,
  parseCatalog,
  visibleModels,
  withEffortSelection,
} from '../src/protocol/catalog.ts';
import type { CatalogModel } from '../src/protocol/catalog.ts';
import { RaccoonError } from '../src/protocol/errors.ts';

/** 断言解析抛 RaccoonError 且分类码符合预期。 */
function expectParseError(payload: unknown, expected: string): RaccoonError {
  try {
    parseCatalog(payload);
  } catch (error) {
    assert.ok(error instanceof RaccoonError, `期望抛出 RaccoonError，实际抛出 ${String(error)}`);
    assert.equal(error.code, expected, `期望分类码 ${expected}，实际 ${error.code}（文案：${error.message}）`);
    return error;
  }
  assert.fail(`期望 parseCatalog 抛出 RaccoonError(code=${expected})，但调用成功返回了`);
}

/** 造一份单模型目录响应。 */
function catalogOf(rows: readonly unknown[]): unknown {
  return { code: 0, data: { categories: [{ models: rows }] } };
}

test('真实形状解析：{code:0,data:{categories:[{models:[…]}]}} → 一条模型、窗口与输出上限取 params、来源 live', () => {
  const payload = {
    code: 0,
    data: {
      categories: [
        {
          models: [
            {
              name: 'glm-5-3',
              model_name: 'glm-5-3',
              params: { context_window: 200000, max_tokens: 8192 },
              tags: ['vision'],
            },
          ],
        },
      ],
    },
  };
  const catalog = parseCatalog(payload, 1_760_000_000_000);
  assert.equal(catalog.models.length, 1, `应解析出 1 条模型，实际 ${catalog.models.length} 条`);
  const model = catalog.models[0]!;
  assert.equal(model.id, 'glm-5-3', `模型 id 应取 model_name=glm-5-3，实际 ${model.id}`);
  assert.equal(model.contextWindow, 200000, `contextWindow 应取 params.context_window=200000，实际 ${String(model.contextWindow)}`);
  assert.equal(model.maxTokens, 8192, `maxTokens 应取 params.max_tokens=8192，实际 ${String(model.maxTokens)}`);
  assert.equal(catalog.source, 'live', `实时解析的 source 应为 live，实际 ${catalog.source}`);
  assert.equal(catalog.fetchedAtMs, 1_760_000_000_000, 'fetchedAtMs 应使用注入的抓取时间');
});

test('隐藏行：visible:false 的模型**保留在目录里**并打上 hidden 标记', () => {
  // 2026-11-10 实测：上游标 visible:false 的 `raccoon-*` 系列**能正常对话、照常计费**。
  // 一律丢弃等于替用户决定「你不该用」，而用户可能正是要那个通道。
  // 改为保留 + 标记，由 showHiddenModels 决定要不要露出来。
  const catalog = parseCatalog(
    catalogOf([
      { model_name: 'hidden-model', visible: false },
      { model_name: 'shown-model' },
    ]),
  );
  assert.equal(catalog.models.length, 2, `两条都应保留在目录里，实际 ${catalog.models.length} 条`);
  const hidden = catalog.models.find((model) => model.id === 'hidden-model');
  const shown = catalog.models.find((model) => model.id === 'shown-model');
  assert.equal(hidden?.hidden, true, 'visible:false 的行应标记 hidden');
  assert.equal(shown?.hidden, false, '普通行 hidden 应为 false');
});

test('visibleModels：默认不展示隐藏模型，开启后才展示', () => {
  const models = parseCatalog(catalogOf([
    { model_name: 'hidden-model', visible: false },
    { model_name: 'shown-model' },
  ])).models;

  assert.deepEqual(
    visibleModels(models, []).map((model) => model.id),
    ['shown-model'],
    '默认只给可见模型 —— 上游标了不可见，日常使用不该撞上随时会消失的模型',
  );
  assert.deepEqual(
    visibleModels(models, [], { showHidden: true }).map((model) => model.id),
    ['hidden-model', 'shown-model'],
    '用户显式开启后应连隐藏模型一起给出',
  );
});

test('同名去重：两条同 model_name 的行 → 只留第一条', () => {
  const catalog = parseCatalog(
    catalogOf([
      { name: '第一条', model_name: 'dup-model' },
      { name: '第二条', model_name: 'dup-model' },
    ]),
  );
  assert.equal(catalog.models.length, 1, `同名模型应只保留 1 条，实际 ${catalog.models.length} 条`);
  assert.equal(catalog.models[0]!.name, '第一条', `应保留第一条（name=第一条），实际 ${catalog.models[0]!.name}`);
});

test('缺 params：目录行没有窗口字段 → contextWindow=131072、maxTokens=8192 保守默认', () => {
  const catalog = parseCatalog(catalogOf([{ model_name: 'no-params-model' }]));
  const model = catalog.models[0]!;
  assert.equal(
    model.contextWindow,
    131072,
    `缺 params 时 contextWindow 应为保守默认 131072，实际 ${String(model.contextWindow)}`,
  );
  assert.equal(model.maxTokens, 8192, `缺 params 时 maxTokens 应为保守默认 8192，实际 ${String(model.maxTokens)}`);
});

test('倍率：上游以数字下发 billing_multiplier → 拼成 x0.75（回归：旧版只认字符串，恒为空）', () => {
  // 真机样本（PROTOCOL-EVIDENCE §1.6）：sn-glm-5-3 的 rate 0.75。
  const catalog = parseCatalog(
    catalogOf([
      { model_name: 'glm-5-3', billing_multiplier: 0.75 },
      { model_name: 'kimi-k3', billing_multiplier: 1 },
    ]),
  );
  const byId = new Map(catalog.models.map((model) => [model.id, model]));
  assert.equal(byId.get('glm-5-3')?.multiplier, 'x0.75', '数字倍率 0.75 应解析为 x0.75');
  assert.equal(byId.get('kimi-k3')?.multiplier, 'x1.00', '数字倍率 1 应解析为 x1.00');
});

test('倍率：折后实际倍率 billing_effective_multiplier 优先于原价倍率', () => {
  // 协议 §4.2：折后实际倍率（≥0）优先，原价倍率兜底。
  const catalog = parseCatalog(
    catalogOf([
      { model_name: 'flash', billing_multiplier: 0.2, billing_effective_multiplier: 0.1 },
      { model_name: 'base-only', billing_multiplier: 0.2 },
    ]),
  );
  const byId = new Map(catalog.models.map((model) => [model.id, model]));
  assert.equal(byId.get('flash')?.multiplier, 'x0.10', '有折后倍率时应优先用折后值');
  assert.equal(byId.get('base-only')?.multiplier, 'x0.20', '没有折后倍率时应回落到原价倍率');
});

test('倍率：限免模型折后倍率为 0 → x0.00（不是空串）', () => {
  const catalog = parseCatalog(
    catalogOf([{ model_name: 'free-model', billing_multiplier: 0.5, billing_effective_multiplier: 0 }]),
  );
  assert.equal(catalog.models[0]!.multiplier, 'x0.00', '限免的 0 倍率应显示 x0.00');
});

test('倍率：字段全缺或非法 → 空串（未知价格），不报错', () => {
  const catalog = parseCatalog(
    catalogOf([
      { model_name: 'no-billing' },
      { model_name: 'bad-billing', billing_multiplier: -1, billing_effective_multiplier: 'abc' },
      { model_name: 'empty-string', billing_multiplier: '' },
    ]),
  );
  const byId = new Map(catalog.models.map((model) => [model.id, model]));
  assert.equal(byId.get('no-billing')?.multiplier, '', '没有倍率字段时应为空串');
  assert.equal(byId.get('bad-billing')?.multiplier, '', '负数/非数字倍率应视为没有该字段');
  assert.equal(byId.get('empty-string')?.multiplier, '', '空串倍率不能被当成 0');
});

test('倍率：字符串形态的倍率仍兼容（旧上游/测试夹具）', () => {
  const catalog = parseCatalog(
    catalogOf([
      { model_name: 'string-billing', billing_multiplier: '0.75' },
      { model_name: 'pre-x-billing', billing_multiplier: 'x1.5' },
    ]),
  );
  const byId = new Map(catalog.models.map((model) => [model.id, model]));
  assert.equal(byId.get('string-billing')?.multiplier, 'x0.75', '字符串数字倍率应补 x 前缀');
  assert.equal(byId.get('pre-x-billing')?.multiplier, 'x1.5', '已带 x 前缀的字符串不应重复加');
});

test('促销文案：上游字段 billing_status_note → 进入 promo（回归：旧版读的字段上游不发）', () => {
  const catalog = parseCatalog(
    catalogOf([
      { model_name: 'flash', billing_status_note: '限时折扣' },
      { model_name: 'plain' },
    ]),
  );
  const byId = new Map(catalog.models.map((model) => [model.id, model]));
  assert.equal(byId.get('flash')?.promo, '限时折扣', 'billing_status_note 应作为促销文案');
  assert.equal(byId.get('plain')?.promo, undefined, '没有促销文案时 promo 应缺省');
});

test('促销文案：discounts 明细存在但全不 active（过期残留）→ 不显示 promo', () => {
  // 目录一次抓取展示数小时，billing_status_note 可能是过期促销的残留：
  // 上游用 billing_discounts[].active 声明进行中的折扣，全不 active 时
  // 挂徽章等于展示一个没有对应折扣的「限时折扣」。
  const catalog = parseCatalog(
    catalogOf([
      {
        model_name: 'expired',
        billing_status_note: '限时折扣',
        billing_discounts: [{ name: '老活动', multiplier: 0.8, active: false }],
      },
      {
        model_name: 'live',
        billing_status_note: '限时折扣',
        billing_discounts: [{ name: '进行中', multiplier: 0.8, active: true }],
      },
      {
        model_name: 'no-entries',
        billing_status_note: '限时折扣',
        billing_discounts: [],
      },
    ]),
  );
  const byId = new Map(catalog.models.map((model) => [model.id, model]));
  assert.equal(byId.get('expired')?.promo, undefined, '明细全不 active 时不应显示过期促销文案');
  assert.equal(byId.get('live')?.promo, '限时折扣', '有 active 折扣时应显示促销文案');
  assert.equal(byId.get('no-entries')?.promo, '限时折扣', '明细为空数组时 note 是唯一信号，照取');
});

test('倍率：极小非零值不被 toFixed(2) 抹成 x0.00（精度兜底分支）', () => {
  const catalog = parseCatalog(
    catalogOf([{ model_name: 'tiny-rate', billing_multiplier: 0.001 }]),
  );
  assert.equal(
    catalog.models[0]!.multiplier,
    'x0.001',
    '极小非零倍率应保留原精度，不能显示成免费的 x0.00',
  );
});

test('倍率：NaN / Infinity / 空白串 / 布尔值 → 空串（非数字一律视为没有该字段）', () => {
  const catalog = parseCatalog(
    catalogOf([
      { model_name: 'nan-rate', billing_multiplier: NaN },
      { model_name: 'inf-rate', billing_multiplier: Infinity },
      { model_name: 'blank-rate', billing_multiplier: '  ' },
      { model_name: 'bool-rate', billing_multiplier: true },
    ]),
  );
  const byId = new Map(catalog.models.map((model) => [model.id, model]));
  for (const id of ['nan-rate', 'inf-rate', 'blank-rate', 'bool-rate']) {
    assert.equal(byId.get(id)?.multiplier, '', `${id} 应解析为空串（未知价格）`);
  }
});

test('识图实测表覆盖 tags：glm-5-3 带 vision 标签 → vision=false；kimi-k3 不带标签 → vision=true', () => {
  assert.ok(MEASURED_TEXT_ONLY.includes('glm-5-3'), 'MEASURED_TEXT_ONLY 应包含 glm-5-3（探针依据）');
  assert.ok(MEASURED_VISION.includes('kimi-k3'), 'MEASURED_VISION 应包含 kimi-k3（探针依据）');

  const catalog = parseCatalog(
    catalogOf([
      { model_name: 'glm-5-3', tags: ['vision'] },
      { model_name: 'kimi-k3' },
    ]),
  );
  const byId = new Map(catalog.models.map((model) => [model.id, model]));
  assert.equal(byId.get('glm-5-3')?.vision, false, `glm-5-3 实测不能读图，vision 应为 false，实际 ${String(byId.get('glm-5-3')?.vision)}`);
  assert.equal(byId.get('kimi-k3')?.vision, true, `kimi-k3 实测能读图，vision 应为 true，实际 ${String(byId.get('kimi-k3')?.vision)}`);
});

test('空目录：categories 为空数组 → 抛 RaccoonError，code=invalid-response', () => {
  expectParseError({ code: 0, data: { categories: [] } }, 'invalid-response');
});

test('200 带业务错误：{code:200003,message:…} → 抛错且保留 upstreamCode=200003', () => {
  const error = expectParseError(
    { code: 200003, message: 'authorization_verify_error' },
    'invalid-response',
  );
  assert.equal(error.upstreamCode, 200003, `应保留上游业务码 200003（数字），实际 ${String(error.upstreamCode)}`);
});

test('兜底目录：FALLBACK_CATALOG → 至少 3 条，且 id/name/contextWindow/maxTokens/vision 齐全、窗口为正数', () => {
  assert.ok(
    FALLBACK_CATALOG.length >= 3,
    `兜底目录至少要有 3 条才能撑起选择器，实际 ${FALLBACK_CATALOG.length} 条`,
  );
  for (const model of FALLBACK_CATALOG as readonly CatalogModel[]) {
    const where = `兜底条目 ${String(model.id)}`;
    assert.equal(typeof model.id, 'string', `${where}：id 应为字符串`);
    assert.ok(model.id.length > 0, `${where}：id 不应为空串`);
    assert.equal(typeof model.name, 'string', `${where}：name 应为字符串`);
    assert.ok(model.name.length > 0, `${where}：name 不应为空串`);
    assert.equal(typeof model.contextWindow, 'number', `${where}：contextWindow 应为数字`);
    assert.ok(model.contextWindow > 0, `${where}：contextWindow 应大于 0，实际 ${String(model.contextWindow)}`);
    assert.equal(typeof model.maxTokens, 'number', `${where}：maxTokens 应为数字`);
    assert.ok(model.maxTokens > 0, `${where}：maxTokens 应大于 0，实际 ${String(model.maxTokens)}`);
    assert.equal(typeof model.vision, 'boolean', `${where}：vision 应为布尔值`);
  }
});

test('禁用名单：visibleModels → 只过滤命中 id 的条目，其余顺序不变', () => {
  const models: CatalogModel[] = [
    { id: 'glm-5-3', name: 'GLM-5.3', vision: false, contextWindow: 131_072, maxTokens: 8_192, multiplier: '', reasoning: false, effortLevels: [], hidden: false },
    { id: 'kimi-k3', name: 'Kimi-K3', vision: true, contextWindow: 262_144, maxTokens: 8_192, multiplier: '', reasoning: false, effortLevels: [], hidden: false },
    { id: 'deepseek-v4.1-flash', name: 'DeepSeek-V4.1-Flash', vision: true, contextWindow: 131_072, maxTokens: 8_192, multiplier: '', reasoning: false, effortLevels: [], hidden: false },
  ];
  const visible = visibleModels(models, ['kimi-k3']);
  assert.deepEqual(
    visible.map((model) => model.id),
    ['glm-5-3', 'deepseek-v4.1-flash'],
    `禁用 kimi-k3 后应剩 glm-5-3 与 deepseek-v4.1-flash，实际 ${JSON.stringify(visible.map((model) => model.id))}`,
  );
});

test('识图判定：glm-5-3-flash 不能被 glm-5-3 的「不能读图」结论误伤', () => {
  // 2026-11-10 对着真实上游核对时发现的缺陷：hits() 用「包含」匹配，
  // `glm-5-3` 把 `sn-glm-5-3-flash` 一起否掉了。
  // 上游给它打了 vision 标签，实测也能读图 —— 一个能用的功能被静默关掉，
  // 而且用户在界面上只看到「没有识图图标」，无从判断是模型不支持还是插件判错了。
  assert.equal(decideVision('sn-glm-5-3-flash', ['fast', 'vision']), true, 'glm-5-3-flash 能读图');
  assert.equal(decideVision('sn-glm-5-3', ['reasoning']), false, 'glm-5-3 实测不能读图');
});

test('识图判定：上游 id 用连字符、实测表用点，归一后仍要命中', () => {
  // 上游叫 sn-sensenova-6-8-flash-lite，表里写 sensenova-6.8-flash-lite。
  assert.equal(decideVision('sn-sensenova-6-8-flash-lite', []), true);
  assert.equal(decideVision('sn-deepseek-v4-1-flash-1017', []), true, '4-1 与 4.1 是同一个模型');
  assert.equal(decideVision('sn-kimi-k3', []), true);
});

test('识图判定：未知模型无标签 → 保守判为 false（宁可少宣称）', () => {
  assert.equal(decideVision('brand-new-model-3000', []), false);
});

test('withEffortSelection：勾选的档位 → 打开开关，按固定顺序去重并丢掉不认识的档位', () => {
  const model: CatalogModel = {
    id: 'glm-5-3',
    name: 'GLM-5.3',
    vision: false,
    contextWindow: 1000000,
    maxTokens: 100000,
    multiplier: 'x0.75',
    reasoning: false,
    effortLevels: [],
    hidden: false,
  };
  const applied = withEffortSelection([model], { 'glm-5-3': ['high', 'low', 'high', 'bogus'] })[0]!;
  assert.equal(applied.reasoning, true, '勾了档位就打开开关');
  assert.deepEqual(applied.effortLevels, ['low', 'high'], '按 EFFORT_LEVELS 顺序去重，未知档位丢弃');
  assert.equal(applied.id, 'glm-5-3', '其余字段不变');
  assert.deepEqual(model.effortLevels, [], '不改输入对象');
});

test('withEffortSelection：没有条目 / 空数组 / 全是不认识的档位 → 保持默认', () => {
  const model: CatalogModel = {
    id: 'glm-5-3',
    name: 'GLM-5.3',
    vision: false,
    contextWindow: 1000000,
    maxTokens: 100000,
    multiplier: 'x0.75',
    reasoning: false,
    effortLevels: [],
    hidden: false,
  };
  for (const selection of [{}, { 'glm-5-3': [] }, { 'glm-5-3': ['bogus'] }]) {
    const [applied] = withEffortSelection([model], selection);
    assert.equal(applied?.reasoning, false, `${JSON.stringify(selection)} 不该打开开关`);
    assert.deepEqual(applied?.effortLevels, [], `${JSON.stringify(selection)} 不该产生档位`);
  }
});

test('withEffortSelection：按模型 id 精确匹配，不误伤同前缀的其它模型', () => {
  const base = { name: 'm', vision: false, contextWindow: 1, maxTokens: 1, multiplier: '', reasoning: false, effortLevels: [] as string[], hidden: false };
  const out = withEffortSelection([{ ...base, id: 'glm-5-3' }, { ...base, id: 'glm-5-3-flash' }], { 'glm-5-3': ['low'] });
  assert.deepEqual(out[0]?.effortLevels, ['low'], '命中同名模型');
  assert.deepEqual(out[1]?.effortLevels, [], '前缀相同的另一个模型不受影响');
});
test('withEffortSelection：模型 id 撞上原型属性（length / map）时不误判、不抛错', () => {
  const base = { name: 'm', vision: false, contextWindow: 1, maxTokens: 1, multiplier: '', reasoning: false, effortLevels: [] as string[], hidden: false };
  // 普通对象 {} 上 `selection['length']` 是继承来的 0、`selection['map']` 是函数；
  // 直接 `requested.includes(...)` 会 TypeError。必须只认 own property。
  const out = withEffortSelection([{ ...base, id: 'length' }, { ...base, id: 'map' }], {});
  for (const model of out) {
    assert.equal(model.reasoning, false, `${model.id} 不该被当成勾了档位`);
    assert.deepEqual(model.effortLevels, []);
  }
});

test('withEffortSelection：__proto__ 键不会变成所有模型的选择', () => {
  const base = { name: 'm', vision: false, contextWindow: 1, maxTokens: 1, multiplier: '', reasoning: false, effortLevels: [] as string[], hidden: false };
  const polluted = JSON.parse('{"__proto__":["low"]}') as Record<string, readonly string[]>;
  const out = withEffortSelection([{ ...base, id: 'glm-5-3' }], polluted);
  assert.equal(out[0]?.reasoning, false, '继承来的 __proto__ 值不能被当成用户选择');
  assert.deepEqual(out[0]?.effortLevels, []);
});
