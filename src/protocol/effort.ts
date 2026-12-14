/**
 * 思考强度（reasoning_effort）探测协议。
 *
 * 上游目录**没有**思考强度的结构化声明：目录行的全部字段里没有任何一处提到档位，
 * 目录里的 `reasoning` 标签也不能当依据（它描述的是 App 侧的路由预设，与是否
 * 真正执行 `reasoning_effort` 无关，见 `docs/PROTOCOL.md` §5.3）。网关对
 * `reasoning_effort` 只做**部分**校验——无意义的哨兵值同样返回 200，所以
 * 「200」证明不了档位被真正执行。
 *
 * 因此档位只能实测，实测协议（与参考实现 CONNECT 一致，顺序即协议）：
 *
 * 1. **baseline** —— 不传 `reasoning_effort`。失败则本次探测什么都不学到，
 *    整体判 `unknown`。
 * 2. **sentinel** —— 发一个不可能存在的值 `probe_sentinel_<24 hex>`。上游
 *    若**接受**它，说明网关不校验该字段，逐档结果全是假阳性：停止并判
 *    `non-validating`，不给档位控件。
 * 3. **levels** —— 只有 sentinel 被**明确拒绝**（validating）之后，逐档测试
 *    的 200 才有意义。
 *
 * 既不是「接受」也不是「明确拒绝」的回答一律把本次探测作废为 `unknown`：
 * 探测花积分，绝不从沉默里猜。探测只由用户显式动作启动；一次暂态的 `unknown`
 * 不得覆盖更早的确定性记录——那条规则在 {@link ./effort-store.ts} 里。
 *
 * @module dsh-connect-raccoon/protocol/effort
 */

/** 一次探测尝试的归一化判定；由发送层把 HTTP 结果映射成它。 */
export interface ProbeAttempt {
  /** 200 且流式开始 —— 证明该值被接受。 */
  accepted: boolean;
  /** 明确拒绝（400/422 或拒绝词命中）—— 这是一个有效回答。 */
  refusal: boolean;
}

/** 探测结论的三种形态。 */
export type EffortValidation = 'unknown' | 'non-validating' | 'validating';

/** 一次探测的完整结果。 */
export interface EffortProbeResult {
  /** 网关是否校验该字段。 */
  validation: EffortValidation;
  /** validating 时逐档被接受的档位；其余形态恒为空数组。 */
  efforts: string[];
}

/**
 * 逐档探测的候选档位。
 *
 * 协议 §5.3 实测 `low / medium / high / xhigh / max` 都被网关放过，但 400 文案
 * 只认 `low、high、max`，且 adapter 实际能提供的档位就是这三个 —— 探测候选
 * 与控件档位保持一致，否则探出 `xhigh` 也没有对应的控件可填。`off` / `minimal`
 * 按协议永不探测，也不进档位映射。
 */
export const PROBE_LEVELS: readonly string[] = Object.freeze(['low', 'medium', 'high']);

/** 拒绝识别词表：命中即「明确拒绝」，是有效回答而非沉默。 */
export const REFUSAL_PHRASES: readonly string[] = Object.freeze([
  'params_invalid',
  'invalid_reasoning_effort',
  'reasoning_effort',
]);

/**
 * 生成 sentinel 值：24 位随机十六进制，保证永不与真实值碰撞。
 *
 * @param randomHex - 返回随机十六进制串的注入函数（测试可控）。
 * @returns sentinel 值，形如 `probe_sentinel_<24 hex>`。
 */
export function sentinelValue(randomHex: () => string): string {
  return `probe_sentinel_${randomHex()}`;
}

/** 该次尝试是否证明该值被接受：接受 = 200 且流式开始（调用方已归一化）。 */
export function isAccepted(attempt: ProbeAttempt): boolean {
  return attempt.accepted === true;
}

/** 该次尝试是否构成一次明确拒绝（调用方已按词表归一化）。 */
export function isRefusal(attempt: ProbeAttempt): boolean {
  return attempt.refusal === true;
}

/** 探测主流程。 */
export async function probeEffort(input: {
  /**
   * 发一次探测请求；传 `undefined` 表示不携带 `reasoning_effort`。
   *
   * 由发送层（client 的探测方法）把 HTTP 响应归一成 {@link ProbeAttempt}。
   */
  send: (effort: string | undefined) => Promise<ProbeAttempt>;
  /** 候选档位；缺省 {@link PROBE_LEVELS}。 */
  levels?: readonly string[];
  /** 中途停止的判定（例如用户取消）；缺省永不停止。 */
  isStopped?: () => boolean;
}): Promise<EffortProbeResult> {
  const levels = input.levels ?? PROBE_LEVELS;
  const stopped = input.isStopped ?? ((): boolean => false);

  // 1. baseline：不传 reasoning_effort。失败说明连最基础的请求都不通，
  //    本次对档位什么都学不到。
  const baseline = await input.send(undefined);
  if (!isAccepted(baseline)) return { validation: 'unknown', efforts: [] };

  // 2. sentinel：上游若接受这个不可能存在的值，说明它不校验该字段，
  //    逐档答案全是假阳性，停止且不给档位控件。
  const sentinel = await input.send(sentinelValue(() => randomHex24()));
  if (stopped()) return { validation: 'unknown', efforts: [] };
  if (isAccepted(sentinel)) return { validation: 'non-validating', efforts: [] };
  if (!isRefusal(sentinel)) return { validation: 'unknown', efforts: [] };

  // 3. 逐档：只有校验成立，逐档的 200 才有意义。明确拒绝是有效回答
  //    （该档不提供），其余沉默作废整次探测，而不是跳过一个档。
  const efforts: string[] = [];
  for (const level of levels) {
    const attempt = await input.send(level);
    if (stopped()) return { validation: 'unknown', efforts: [] };
    if (isAccepted(attempt)) {
      efforts.push(level);
      continue;
    }
    if (!isRefusal(attempt)) return { validation: 'unknown', efforts: [] };
  }
  return { validation: 'validating', efforts };
}

/** 24 位随机十六进制。 */
function randomHex24(): string {
  const bytes = new Uint8Array(12);
  globalThis.crypto.getRandomValues(bytes);
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
}
