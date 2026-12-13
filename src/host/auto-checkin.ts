/**
 * 自动签到的纯函数：北京时间日期键与下一次零点延迟。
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
