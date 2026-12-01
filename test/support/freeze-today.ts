/**
 * 冻结「今天」的日期，供依赖东八区自然日/周/月边界的测试用例使用。
 *
 * 背景（2026-11-30 / 12-01 连续两次踩到）：
 * 一批测试用真实时钟推算「今天 / 本周一 / 本月 1 号」，断言却按主路径写死。于是：
 *   - 今天恰好是周一 → 周锚点与今天撞车，同一天 upsert 覆盖（期望 15000 实际 10000）
 *   - 今天恰好是 1 号 → 月锚点覆盖今日步数；且「昨天」落到上个月，本月月历里找不到
 *   - 今天恰好是周一 → OT-4 用「本周的周二/周三」写到了未来
 * 这些都不是功能 bug，是测试对真实时钟的隐式依赖。
 *
 * 做法：把 `Date.now()` 固定到 **2026-06-17（东八区周三、月中）**——非周一、非月初、
 * 非年末，只走主路径。业务代码里的日期推算全部经过 `Date.now()`（`bjToday0`/`bjDateStr`
 * 等都接 now 参数或默认 `Date.now()`），所以覆盖它即可。
 *
 * 注意：
 * - 只影响调用本函数的测试文件（node:test 每个文件独立进程）；
 * - `new Date(x)`（带参数）不受影响，`new Date()`（无参）仍是真实时间——
 *   业务代码里没有无参 `new Date()` 参与日期口径计算；
 * - 想测「周一 / 月初 / 年末」这些边界本身，用 `freezeToday('2026-06-15')` 单独指定。
 */
export const DEFAULT_FROZEN_DAY = '2026-06-17';

/** 冻结后的「当前偏移」：advanceClock 累加，让模块级 TTL 缓存能过期 */
let clockOffset = 0;
let frozenBase = 0;

/** 把 Date.now 固定到某天东八区上午 10 点（避开 0 点/24 点的边界歧义） */
export function freezeToday(day = DEFAULT_FROZEN_DAY, hour = 10): number {
  const fixed = Date.parse(`${day}T${String(hour).padStart(2, '0')}:00:00+08:00`);
  if (!Number.isFinite(fixed)) throw new Error(`freezeToday: 无法解析日期 ${day}`);
  frozenBase = fixed;
  clockOffset = 0;
  Date.now = () => frozenBase + clockOffset;
  return fixed;
}

/**
 * 推进冻结时钟（毫秒）。
 *
 * 为什么需要：业务里有模块级 TTL 缓存（如 werun-board 的省份索引 60s、
 * Redis 冷却、限流窗口），判据是 `Date.now() - cache.at < ttl`。
 * 时钟完全不动时差恒为 0 → 缓存**永不过期**，第二个用例就会读到第一个用例留下的旧数据
 * （2026-12-01 实测：WB4/WB7 省份断言挂在这）。
 */
export function advanceClock(ms: number): void {
  clockOffset += ms;
}

/** 恢复真实时钟（同文件内多个用例需要不同「今天」时用） */
export function unfreezeToday(): void {
  // eslint-disable-next-line no-restricted-globals
  delete (Date as unknown as { now?: number }).now;
  // delete 之后 Date.now 回到原型方法（原生）
}