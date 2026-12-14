/**
 * 思考强度探测结果的缓存。
 *
 * 探测花积分，所以结论必须落盘复用：按**账号 + 目录行指纹**存一份 JSON，
 * 有效期 14 天。上游改了这一行（能力标签、上下文窗口、输出上限变了）指纹就变，
 * 自动作废重测。
 *
 * 关键不变量：**一次暂态的 `unknown` 不得覆盖更早的确定性记录**（validating /
 * non-validating）。一次网络抖动的沉默不能把「已经确认过」的结论冲掉 ——
 * 那会让用户看到档位控件莫名消失。
 *
 * @module dsh-connect-raccoon/protocol/effort-store
 */

import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import type { EffortProbeResult, EffortValidation } from './effort.ts';

/** 探测结论缓存有效期：14 天（与参考实现 CONNECT 一致）。 */
export const EFFORT_PROBE_TTL_MS = 14 * 24 * 60 * 60 * 1000;

/** 缓存文件名（位于 `~/.dsh` 下，与参考实现的存放位置一致）。 */
export const EFFORT_PROBE_FILENAME = '.raccoon-probe.json';

/** 一条缓存记录。 */
export interface EffortProbeRecord {
  /** 探测用的账号 id。 */
  accountId: string;
  /** 目录行指纹（能力变化即作废）。 */
  fingerprint: string;
  /** 探测结论。 */
  result: EffortProbeResult;
  /** 探测时间（毫秒）。 */
  atMs: number;
}

/** 缓存文件的最小形状。 */
export interface EffortProbeFile {
  schemaVersion: 1;
  records: EffortProbeRecord[];
}

/** 该结论是否「确定性」（可覆盖暂态记录、也不被暂态记录覆盖）。 */
export function isDecisive(validation: EffortValidation): boolean {
  return validation !== 'unknown';
}

/**
 * 计算一条目录行的指纹。
 *
 * 取**能力相关**的字段：id、能力标签、上下文窗口、输出上限。上游改了其中任何
 * 一项，指纹变化 ⇒ 旧探测结论作废重测；纯展示字段（名字、促销）变化不触发重测。
 *
 * @param input - 目录行的能力字段。
 * @returns 稳定的指纹串。
 */
export function fingerprintOf(input: {
  id: string;
  vision: boolean;
  contextWindow: number;
  maxTokens: number;
}): string {
  return [
    input.id,
    input.vision ? 'v' : 't',
    String(input.contextWindow),
    String(input.maxTokens),
  ].join('|');
}

/**
 * 判断一次新记录能否覆盖缓存里的旧记录。
 *
 * 规则：
 * - 新记录是确定性结论（validating/non-validating）→ 总是覆盖（含覆盖旧 unknown）；
 * - 新记录是 unknown → 只有缓存里没有该键、或旧记录同样是 unknown 时才写，
 *   **不覆盖确定性结论**。
 *
 * @param existing - 缓存里的旧记录；undefined 表示没有。
 * @param incoming - 新探测出的记录。
 * @returns 是否允许写入。
 */
export function mayOverwrite(
  existing: EffortProbeRecord | undefined,
  incoming: EffortProbeRecord,
): boolean {
  if (existing === undefined) return true;
  if (isDecisive(incoming.result.validation)) return true;
  return !isDecisive(existing.result.validation);
}

/** 该记录是否仍在有效期内。 */
export function isFresh(record: EffortProbeRecord, nowMs: number): boolean {
  return nowMs - record.atMs <= EFFORT_PROBE_TTL_MS;
}

/**
 * 从缓存里取一条**仍然有效**的记录。
 *
 * @param records - 缓存里的全部记录。
 * @param accountId - 账号 id。
 * @param fingerprint - 目录行指纹。
 * @param nowMs - 当前时间（注入便于测试）。
 * @returns 命中且未过期的记录；否则 undefined。
 */
export function lookup(
  records: readonly EffortProbeRecord[],
  accountId: string,
  fingerprint: string,
  nowMs: number,
): EffortProbeRecord | undefined {
  const found = records.find(
    (record) => record.accountId === accountId && record.fingerprint === fingerprint,
  );
  return found !== undefined && isFresh(found, nowMs) ? found : undefined;
}

/** 解析 DSH home：`$DSH_HOME` 优先，否则 `~/.dsh`。 */
export function probeCacheDir(env: NodeJS.ProcessEnv = process.env): string {
  const configured = env['DSH_HOME'];
  return typeof configured === 'string' && configured.trim() !== ''
    ? configured.trim()
    : join(homedir(), '.dsh');
}

/** 缓存文件路径。 */
export function probeCachePath(env: NodeJS.ProcessEnv = process.env): string {
  return join(probeCacheDir(env), EFFORT_PROBE_FILENAME);
}

/** 读缓存文件；不存在或坏 JSON 都当作空缓存（探测可以重跑）。 */
export async function readProbeCache(
  path: string = probeCachePath(),
): Promise<EffortProbeRecord[]> {
  try {
    const raw = await readFile(path, 'utf8');
    const parsed: unknown = JSON.parse(raw);
    if (
      parsed === null ||
      typeof parsed !== 'object' ||
      Array.isArray(parsed) ||
      !Array.isArray((parsed as { records?: unknown }).records)
    ) {
      return [];
    }
    return (parsed as { records: unknown[] }).records.filter(
      (item): item is EffortProbeRecord =>
        item !== null &&
        typeof item === 'object' &&
        typeof (item as EffortProbeRecord).accountId === 'string' &&
        typeof (item as EffortProbeRecord).fingerprint === 'string' &&
        (item as EffortProbeRecord).result !== null &&
        typeof (item as EffortProbeRecord).result === 'object',
    );
  } catch {
    return [];
  }
}

/**
 * 合并写入缓存：按 mayOverwrite 过滤后整份重写（临时文件 + rename）。
 *
 * 同键多条记录只保留一条（后写者胜，前提是允许覆盖）。
 *
 * @param records - 现有记录。
 * @param incoming - 新探测出的记录。
 * @param path - 缓存文件路径。
 * @returns 写入后的记录列表。
 */
export async function writeProbeCache(
  records: readonly EffortProbeRecord[],
  incoming: EffortProbeRecord,
  path: string = probeCachePath(),
): Promise<EffortProbeRecord[]> {
  const key = `${incoming.accountId}|${incoming.fingerprint}`;
  const existing = records.find((record) => `${record.accountId}|${record.fingerprint}` === key);
  // 新记录是暂态 unknown、旧记录是确定性结论时**整体不写**：既不覆盖旧结论，
  // 也不能留下同键的重复记录（否则 lookup 的 find 会取到旧的，但文件里是脏的）。
  if (existing !== undefined && !mayOverwrite(existing, incoming)) return [...records];
  const filtered = records.filter((record) => `${record.accountId}|${record.fingerprint}` !== key);
  const next = [...filtered, incoming];
  await mkdir(dirname(path), { recursive: true });
  // 临时文件名带进程号：runtime 内写入是串行的（单循环逐条写），同进程内无冲突；
  // 跨进程同时写同一缓存时可能撞名，但 rename 是原子替换，最坏结果是留下一个
  // .tmp 残留文件，不会写坏正式文件（缓存是可重建的，残留无实质影响）。
  const temp = `${path}.${process.pid}.tmp`;
  await writeFile(
    temp,
    JSON.stringify({ schemaVersion: 1, records: next } satisfies EffortProbeFile, null, 2),
    'utf8',
  );
  await rename(temp, path);
  return next;
}
