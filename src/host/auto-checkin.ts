/**
 * 自动签到的纯函数：北京时间日期键、下一次零点延迟、当天是否已领取。
 *
 * 单独成模块是为了能不经整个运行时单测：签到是写操作，日期边界算错会
 * 重复领取或整天不领。
 *
 * @module dsh-connect-raccoon/host/auto-checkin
 */

const BEIJING_OFFSET_MS = 8 * 3600_000;
const DAY_MS = 86_400_000;
/** 零点后再等一分钟，避开服务端的跨日边界。 */
const MIDNIGHT_BUFFER_MS = 60_000;

/**
 * 北京时间的日期键（`YYYY-MM-DD`）。
 *
 * @param nowMs - 当前时间（epoch 毫秒）。
 * @returns 北京时间的日期。
 */
export function beijingDay(nowMs: number): string {
  return new Date(nowMs + BEIJING_OFFSET_MS).toISOString().slice(0, 10);
}

/**
 * 距离下一个北京时间零点（再留一分钟缓冲）的毫秒数。
 *
 * @param nowMs - 当前时间（epoch 毫秒）。
 * @returns 1 到一个整日加一分钟之间的正数。
 */
export function msUntilNextBeijingDay(nowMs: number): number {
  const beijingNow = nowMs + BEIJING_OFFSET_MS;
  return DAY_MS - (beijingNow % DAY_MS) + MIDNIGHT_BUFFER_MS;
}

/**
 * 账单里是否已有今天的领取记录。
 *
 * 上游没有专门的「今天领过没有」字段，只能看账单文本里有没有北京日期。
 *
 * @param bills - `/bills` 的任意响应。
 * @param nowMs - 当前时间。
 * @returns 已出现今天的日期为 true。
 */
export function todayAlreadyClaimed(bills: unknown, nowMs: number): boolean {
  // JSON.stringify(undefined) 返回 undefined 而不是字符串：空账单按「没领过」处理。
  const text = JSON.stringify(bills) ?? '';
  return text.includes(beijingDay(nowMs));
}
