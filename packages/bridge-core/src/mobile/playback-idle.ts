/** 只调度后台工作，不授予访问权限。分段读取、切歌和短时缓冲间隙共享同一静默期。 */
export const MOBILE_BACKGROUND_IDLE_MS = 30_000

export function playbackIdleWindow(now: () => number = () => performance.now()) {
  let until = -Infinity
  return {
    note() { until = now() + MOBILE_BACKGROUND_IDLE_MS },
    busy() { return now() < until },
  }
}
