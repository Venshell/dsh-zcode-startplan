/**
 * 从官方首页 HTML 提取**最新客户端版本号**。
 *
 * ## 为什么不用固定常量
 *
 * 服务端的版本门控会随官方版本推进而抬高（实测：`3.14.3` → `3.16.3` → `3.17.2`
 * 每次都让旧值失效，表现为「活动存在但探测不到」）。钉死一个值，早晚会静默过期。
 *
 * ## 数据来源（2026-11-10 实测）
 *
 * `https://zcode.z.ai/` 重定向到 `/cn`，返回的 HTML（约 280KB）里带着**全部**
 * 发布版本的下载链接，格式统一：
 * ```
 * https://cdn-zcode.z.ai/zcode/electron/releases/<VERSION>/<platform>/ZCode-<VERSION>-<arch>.<ext>
 * ```
 * 取 `<VERSION>` 的最大值即官方当前最新版。
 *
 * ## 失败处理
 *
 * 网络不可达 / HTML 结构变更时**返回 null**，调用方回落到内置下限。
 * 绝不抛异常——探测版本号的失败不该阻断领取链路。
 */

import { currentGatedMinAppVersion, setGatedMinAppVersion } from './upstream.js'

export const ZCODE_SITE_ORIGIN = 'https://zcode.z.ai'

/** 单次抓取超时（首页 280KB，5 秒足够；慢网给 8 秒）。 */
const FETCH_TIMEOUT_MS = 8_000

/** 版本号缓存时长：一天。官方不会一小时发一版，多刷只会被 CDN 限流。 */
const VERSION_CACHE_TTL_MS = 24 * 60 * 60_000

/** `releases/<x.y.z>/` 出现处即官方发布过的版本。 */
const RELEASE_PATH_PATTERN = /releases\/(\d+\.\d+\.\d+)\//g

/** 进程内缓存（成功才写；失败下次重试）。 */
let cache = { at: 0, version: undefined }

/**
 * 点分版本比较（与 upstream.js 的 compareZcodeAppVersion 同语义）。
 * @returns {number} 负数表示 a < b
 */
function compareVersion(a, b) {
  const seg = (v) =>
    String(v)
      .split('.')
      .map((part) => {
        const m = /^\s*(\d+)/.exec(part)
        return m === null ? 0 : Number(m[1])
      })
  const left = seg(a)
  const right = seg(b)
  for (let i = 0; i < Math.max(left.length, right.length); i += 1) {
    const l = left[i] ?? 0
    const r = right[i] ?? 0
    if (l !== r) return l < r ? -1 : 1
  }
  return 0
}

/** 从 HTML 文本里取最高版本号；没有返回 undefined。 */
export function extractLatestVersion(html) {
  if (typeof html !== 'string' || html.length === 0) return undefined
  const seen = new Set()
  for (const match of html.matchAll(RELEASE_PATH_PATTERN)) seen.add(match[1])
  if (seen.size === 0) return undefined
  return [...seen].sort(compareVersion).at(-1)
}

/**
 * 抓官方最新版本号。
 *
 * @param {{ fetchImpl?: typeof fetch, now?: () => number, force?: boolean }} [options]
 * @returns {Promise<string | undefined>} 失败返回 undefined（调用方回落到内置下限）
 */
export async function fetchLatestClientVersion(options = {}) {
  const fetchImpl = options.fetchImpl ?? globalThis.fetch
  const now = options.now ?? (() => Date.now())

  if (options.force !== true && cache.version !== undefined && now() - cache.at < VERSION_CACHE_TTL_MS) {
    return cache.version
  }

  try {
    const response = await fetchImpl(`${ZCODE_SITE_ORIGIN}/`, {
      method: 'GET',
      redirect: 'follow',
      headers: {
        // 首页是公开页面，用普通浏览器 UA 即可（不带任何 ZCode 凭据）。
        'User-Agent':
          'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/152.0.0.0 Safari/537.36',
        Accept: 'text/html',
      },
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    })
    if (!response.ok) return undefined
    const html = await response.text()
    const version = extractLatestVersion(html)
    if (version === undefined) return undefined
    cache = { at: now(), version }
    return version
  } catch {
    /** 网络不通 / 超时 / HTML 结构变化 → 不缓存、不抛，让调用方用内置下限。 */
    return undefined
  }
}

/** 测试用：清空缓存。 */
export function resetVersionCache() {
  cache = { at: 0, version: undefined }
}

/**
 * 失败触发刷新无果后的冷却时长。
 *
 * 版本页约 280KB：闸门真抬高时一次强刷就够；抓不到 / 版本没变高时，
 * 若每个失败调用都再抓一遍，只会把官方首页打成热点，还给每次失败
 * 叠加最长 8 秒等待。冷却期内直接沿用当前下限，过期后的下一次
 * 疑似闸门失败再试 —— 既不永久放弃，也不连环抓取。
 */
export const VERSION_GATE_REFRESH_COOLDOWN_MS = 60_000

/**
 * 构造「疑似版本闸门失败 → 强刷官方版本 → 抬高下限」的刷新器。
 *
 * 与启动预热的区别：这里**绕过 24h 缓存**（`force: true`）。启动时
 * 探到的版本可能已经过期，失败当下要的是此刻的官方最新版。
 *
 * 并发失败合并为同一次抓取：闸门抬高往往让一批在途请求同时吃
 * 静默丢弃，它们等的是同一个答案，没必要各抓一遍首页。
 *
 * @param {{
 *   fetchImpl?: typeof fetch,
 *   now?: () => number,
 *   cooldownMs?: number,
 * }} [defaults]
 * @returns {{
 *   refresh: (overrides?: { fetchImpl?: typeof fetch, now?: () => number, cooldownMs?: number }) =>
 *     Promise<{ raised: boolean, before: string, after: string, version: string | undefined, skipped: boolean }>,
 *   reset: () => void,
 * }}
 */
export function createVersionGateRefresher(defaults = {}) {
  /** 在途的强刷（并发失败共享）；无在途时为 null。 */
  let inFlight = null
  /** 上次强刷无果后的冷却截止时刻（注入时钟的毫秒）。 */
  let cooldownUntil = 0

  async function refresh(overrides = {}) {
    if (inFlight !== null) return inFlight
    const now = overrides.now ?? defaults.now ?? (() => Date.now())
    const before = currentGatedMinAppVersion()
    if (now() < cooldownUntil) {
      return { raised: false, before, after: before, version: undefined, skipped: true }
    }
    const cooldownMs = overrides.cooldownMs ?? defaults.cooldownMs ?? VERSION_GATE_REFRESH_COOLDOWN_MS
    inFlight = (async () => {
      try {
        const version = await fetchLatestClientVersion({
          fetchImpl: overrides.fetchImpl ?? defaults.fetchImpl,
          now,
          force: true,
        })
        const after = setGatedMinAppVersion(version)
        const raised = after !== before
        if (!raised) cooldownUntil = now() + cooldownMs
        return { raised, before, after, version, skipped: false }
      } catch {
        /**
         * `fetchLatestClientVersion` 本身不抛；这里兜住注入实现等
         * 意外异常 —— 刷新失败只能意味着「不重试」，绝不能把原始的
         * 静默丢弃错误换成一个探测错误。
         */
        cooldownUntil = now() + cooldownMs
        return { raised: false, before, after: currentGatedMinAppVersion(), version: undefined, skipped: false }
      } finally {
        inFlight = null
      }
    })()
    return inFlight
  }

  return {
    refresh,
    /** 测试用：清掉在途引用与冷却（不影响已抬高的下限，那是 upstream 的状态）。 */
    reset() {
      inFlight = null
      cooldownUntil = 0
    },
  }
}

/**
 * 进程级共享刷新器：plan-client 是单实例，但本地端点 / 网关等入口
 * 可能各持一个 client —— 首页抓取的合并与冷却必须是进程级的，
 * 否则每个入口各抓一遍，合并就形同虚设。
 */
const sharedVersionGateRefresher = createVersionGateRefresher()

/**
 * 疑似版本闸门失败后强刷官方版本并抬高下限。
 * @returns {Promise<{ raised: boolean, before: string, after: string, version: string | undefined, skipped: boolean }>}
 */
export function refreshGatedVersionAfterFailure(options = {}) {
  return sharedVersionGateRefresher.refresh(options)
}

/** 测试用：清掉共享刷新器的在途引用与冷却。 */
export function resetVersionGateRefreshState() {
  sharedVersionGateRefresher.reset()
}
