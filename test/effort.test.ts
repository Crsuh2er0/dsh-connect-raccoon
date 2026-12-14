import test from 'node:test';
import assert from 'node:assert/strict';

import {
  PROBE_LEVELS,
  isAccepted,
  isRefusal,
  probeEffort,
  sentinelValue,
  type ProbeAttempt,
} from '../src/protocol/effort.ts';

/** 按预设脚本依次返回判定；脚本用尽后返回沉默（既非接受也非拒绝）。 */
function sendScripted(script: readonly ProbeAttempt[]) {
  let call = 0;
  return async (): Promise<ProbeAttempt> => {
    const next = script[call];
    call += 1;
    return next ?? { accepted: false, refusal: false };
  };
}

test('sentinel：形如 probe_sentinel_ 加 24 位十六进制', () => {
  const value = sentinelValue(() => 'a1b2c3d4e5f6a1b2c3d4e5f6');
  assert.equal(value, 'probe_sentinel_a1b2c3d4e5f6a1b2c3d4e5f6');
});

test('isAccepted / isRefusal：只认归一化后的布尔', () => {
  assert.equal(isAccepted({ accepted: true, refusal: false }), true);
  assert.equal(isAccepted({ accepted: false, refusal: true }), false);
  assert.equal(isRefusal({ accepted: false, refusal: true }), true);
  assert.equal(isRefusal({ accepted: true, refusal: false }), false);
  // 沉默：既非接受也非拒绝，既不作数也不构成回答。
  assert.equal(isAccepted({ accepted: false, refusal: false }), false);
  assert.equal(isRefusal({ accepted: false, refusal: false }), false);
});

test('baseline 失败 → unknown，且不再测 sentinel', async () => {
  // baseline 被拒（例如 401）：对档位什么都学不到，整体 unknown。
  const send = sendScripted([{ accepted: false, refusal: true }]);
  const result = await probeEffort({ send });
  assert.deepEqual(result, { validation: 'unknown', efforts: [] });
});

test('baseline 沉默 → unknown（网络抖动不猜）', async () => {
  const send = sendScripted([{ accepted: false, refusal: false }]);
  const result = await probeEffort({ send });
  assert.deepEqual(result, { validation: 'unknown', efforts: [] });
});

test('sentinel 被接受 → non-validating，不给档位（逐档答案全是假阳性）', async () => {
  // 上游不校验该字段：sentinel 这种不可能存在的值也照单全收，
  // 此时任何逐档的 200 都证明不了档位被执行，停止且不给控件。
  const send = sendScripted([
    { accepted: true, refusal: false },
    { accepted: true, refusal: false },
  ]);
  const result = await probeEffort({ send });
  assert.deepEqual(result, { validation: 'non-validating', efforts: [] });
});

test('sentinel 被明确拒绝 → 逐档测试，全部接受则 validating', async () => {
  const send = sendScripted([
    { accepted: true, refusal: false }, // baseline
    { accepted: false, refusal: true }, // sentinel 被拒
    { accepted: true, refusal: false }, // low
    { accepted: true, refusal: false }, // medium
    { accepted: true, refusal: false }, // high
  ]);
  const result = await probeEffort({ send });
  assert.deepEqual(result, { validation: 'validating', efforts: [...PROBE_LEVELS] });
});

test('逐档中某档被明确拒绝 → 该档不进列表，其余保留', async () => {
  const send = sendScripted([
    { accepted: true, refusal: false },
    { accepted: false, refusal: true },
    { accepted: true, refusal: false }, // low 接受
    { accepted: false, refusal: true }, // medium 被拒
    { accepted: true, refusal: false }, // high 接受
  ]);
  const result = await probeEffort({ send });
  assert.deepEqual(result, { validation: 'validating', efforts: ['low', 'high'] });
});

test('逐档中出现沉默 → 整次作废为 unknown，不跳过该档继续猜', async () => {
  const send = sendScripted([
    { accepted: true, refusal: false },
    { accepted: false, refusal: true },
    { accepted: true, refusal: false }, // low 接受
    { accepted: false, refusal: false }, // medium 沉默：无法判定
  ]);
  const result = await probeEffort({ send });
  assert.deepEqual(result, { validation: 'unknown', efforts: [] });
});

test('中途停止（如用户取消）→ unknown，不留下半截结论', async () => {
  let call = 0;
  const send = async (): Promise<ProbeAttempt> => {
    call += 1;
    if (call === 1) return { accepted: true, refusal: false };
    return { accepted: false, refusal: false };
  };
  const result = await probeEffort({ send, isStopped: () => true });
  assert.deepEqual(result, { validation: 'unknown', efforts: [] });
});

test('validating 但零档位接受 → efforts 为空（界面不显示档位）', async () => {
  const send = sendScripted([
    { accepted: true, refusal: false },
    { accepted: false, refusal: true },
    { accepted: false, refusal: true }, // low 拒
    { accepted: false, refusal: true }, // medium 拒
    { accepted: false, refusal: true }, // high 拒
  ]);
  const result = await probeEffort({ send });
  assert.deepEqual(result, { validation: 'validating', efforts: [] });
});
