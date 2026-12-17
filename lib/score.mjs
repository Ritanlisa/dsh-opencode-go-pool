/**
 * 评分公式（纯函数）：score = (100 - 用量%) / max(距重置天数 - reserveDays, 0)
 *
 * 用量% 取 5 小时滚动窗口（rolling）、周（weekly）、月（monthly）三个窗口中**已用百分比的最大值**：
 * 哪个窗口最先顶满，哪个就是当前真正的约束；只看月额度会选出 5h / 周已经用尽的号。
 * 距重置天数仍取 monthly.resetsAt（套餐周期）；分子为 0（任一窗口打满）→ 0 分，不参与竞争。
 *
 * 边界语义：
 * - 任一窗口用量已满（percent >= 100）→ 0 分（不参与竞争）；
 * - 落在重置前 reserveDays 天以内（分母 0）→ 正无穷（用光为止，最优先）；
 * - 没有用量数据 → NaN，排序时排在有分数者之后；
 * - resetsAt 缺失 → 视为 30 天后（保守，不因缺数据把号推到最前面）。
 */

/** 缺失 resetsAt 时的保守假设：30 天。 */
const ASSUMED_CYCLE_DAYS = 30

/** 参与打分的三个用量窗口，按从短到长。 */
const WINDOWS = ['rolling', 'weekly', 'monthly']

/**
 * 生效用量百分比：rolling(5h) / weekly / monthly 中已用最大者。
 * @param {object|undefined} usage - 归一化用量 {rolling, weekly, monthly}。
 * @returns {number} 已用百分比（可能 > 100）；三个窗口都没有数值时为 NaN。
 */
export function effectivePercent(usage) {
  if (usage === undefined || usage === null) return Number.NaN
  let max = Number.NaN
  for (const key of WINDOWS) {
    const percent = usage[key]?.percent
    if (typeof percent === 'number' && Number.isFinite(percent) && (Number.isNaN(max) || percent > max)) max = percent
  }
  return max
}

/**
 * 一个账号的优先级分数。
 * @param {object|undefined} usage - 归一化用量 {rolling, weekly, monthly}。
 * @param {number} reserveDays - 预留天数（分母里的 3.5）。
 * @param {number} [now] - 当前时间戳（测试注入）。
 * @returns {number} 分数；无数据为 NaN。
 */
export function scoreOf(usage, reserveDays, now = Date.now()) {
  if (usage === undefined || usage === null) return Number.NaN
  const percent = effectivePercent(usage)
  if (typeof percent !== 'number' || !Number.isFinite(percent)) return Number.NaN
  const usable = (100 - Math.min(Math.max(percent, 0), 100)) / 100
  if (usable <= 0) return 0
  const resetsAt = usage.monthly?.resetsAt
  const daysLeft = (typeof resetsAt === 'number' && Number.isFinite(resetsAt))
    ? (resetsAt - now) / 86400000
    : ASSUMED_CYCLE_DAYS
  const denominator = Math.max(daysLeft - reserveDays, 0)
  if (denominator === 0) return Number.POSITIVE_INFINITY
  return usable / denominator
}
