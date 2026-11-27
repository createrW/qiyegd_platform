/**
 * 重试判定（KTD8/KTD9）。以下 bull 行为已对照 backend/node_modules/bull 4.16.5 源码核实：
 * - attemptsMade 在 moveToFailed → _saveAttempt 中先自增，再以 attemptsMade < attempts 决定是否重试；
 *   因此处理器内 `attemptsMade + 1 >= attempts` 即本次为该 job 的最后一次尝试；
 * - 指数退避 lib/backoffs.js：round((2^attemptsMade − 1) × delay)，attemptsMade 为自增后的值；
 * - stalled 回收使用独立的 stalledCounter，不增加 attemptsMade。
 */

/** 本轮中断次数达到该值时，对账器不再补投而是置失败 */
export const INTERRUPTED_ATTEMPT_LIMIT = 3

export function isFinalJobAttempt(attemptsMade: number, attempts: number): boolean {
  return attemptsMade + 1 >= attempts
}

/** @param attemptsMadeAfterFailure 本次失败计入后的 attemptsMade（即处理器内 job.attemptsMade + 1） */
export function backoffDelayMs(attemptsMadeAfterFailure: number, baseDelayMs: number): number {
  return Math.round((2 ** attemptsMadeAfterFailure - 1) * baseDelayMs)
}

export function nextRetryAt(now: Date, attemptsMadeAfterFailure: number, baseDelayMs: number): Date {
  return new Date(now.getTime() + backoffDelayMs(attemptsMadeAfterFailure, baseDelayMs))
}

/** 每轮上限减去本轮已失败的尝试数（中断不计入，与 bull 口径一致） */
export function remainingAutoAttempts(maxAttempts: number, failedAttempts: number): number {
  return Math.max(0, maxAttempts - failedAttempts)
}

/** 总轮次 = 首轮 + 手动重试轮次 */
export function canManualRetry(currentRound: number, maxRounds: number): boolean {
  return currentRound < maxRounds
}
