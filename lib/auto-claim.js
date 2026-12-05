/**
 * 营销活动自动领取（0.6.x）。
 *
 * ## 分工：探测自动，领取可开关
 *
 * - **探测**永远自动：活动发现在 `/claimable`（GET、零 captcha、不消耗任何
 *   用户资源），面板一打开就能拿到当前投放的 plan_id；
 * - **领取**是开关项：它是「代替用户花掉一个活动资格 + 烧一次设备 captcha」，
 *   必须显式开启（面板「自动领取」拨盘，或 config.autoClaim.enabled）。
 *   `enabled=false` 时定时 tick 直接空转 —— 用户仍可手动点「领取」。
 *
 * ## 状态机
 *
 * ```
 * tick()（enabled=false → 直接返回）
 *        → 对每个启用账号先 reportActivation（补活跃信号，preview 不再恒空）
 *        → fetchClaimablePlans（marketing/touch，GET、零 captcha）
 *        → 发现「未见过、且不在 1004 冷却内」的 planId 才走领取链路
 *        → 0（成功）/ 1003（已领过）/ 1005（领完）记入 seen，不再重试
 *        → 1004 记 6 小时冷却（投放会扩量，不能永久放弃）；期内跳过
 *        → 其它码（网络失败 / captcha 失败）不记 —— 下轮重试
 * ```
 *
 * ## 为什么必须记「已见」集合
 *
 * captcha 是设备级的稀缺资源（产出要 CDP 会话 + 有退避闸门 + 烧设备信誉）。
 * 活动投放一旦上线会**持续存在数天**：不记集合的话每 30 分钟就会对同一个
 * planId 白 mint 一次 captcha，吃一次 `1003`。`0`/`1003`/`1005` 是三种
 * 「这个 planId 已无蜡可蜡」的终态，见码即记。
 *
 * 持久化到 `dataDir/auto-claim-state.json`（非凭据，无需加密）：
 * `{ version: 1, seen: { "<accountId>": { "<planId>": { code, at, until? } } } }`。
 * `until` 只出现在 1004 冷却记录上。
 */

import { readFileSync, writeFileSync, mkdirSync } from 'node:fs'
import { dirname } from 'node:path'

const STATE_VERSION = 1

/** 这些业务码代表「该 planId 的领取已到终态」，不再重试。 */
const TERMINAL_CODES = new Set([0, 1003, 1005])

/**
 * `1004`（不符合领取条件）的冷却。它不是终态：投放范围会变，
 * 永久记下「不再试」会错过后来扩到这个账号的活动。
 * 期内不 mint captcha；到期后清记录，重新探测。
 */
const INELIGIBLE_COOLDOWN_MS = 6 * 60 * 60 * 1000

/** 读持久化状态；坏文件按空状态处理（丢失集合的代价只是多一次 1003，可接受）。 */
export function loadAutoClaimState(file) {
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8'))
    if (parsed === null || typeof parsed !== 'object' || parsed.version !== STATE_VERSION) return {}
    const seen = {}
    for (const [accountId, plans] of Object.entries(parsed.seen ?? {})) {
      if (typeof accountId !== 'string' || plans === null || typeof plans !== 'object') continue
      const record = {}
      for (const [planId, item] of Object.entries(plans)) {
        if (typeof planId !== 'string' || planId.length === 0) continue
        if (item === null || typeof item !== 'object') continue
        const code = item.code
        if (code === 1004) {
          /** 冷却过期就丢掉，让它重新进入探测。 */
          const until = Number(item.until)
          if (!Number.isFinite(until) || until <= Date.now()) continue
          record[planId] = { code, at: Number.isFinite(item.at) ? item.at : 0, until }
          continue
        }
        if (!TERMINAL_CODES.has(code)) continue
        record[planId] = { code, at: Number.isFinite(item.at) ? item.at : 0 }
      }
      if (Object.keys(record).length > 0) seen[accountId] = record
    }
    return seen
  } catch {
    return {}
  }
}

export function saveAutoClaimState(file, seen) {
  try {
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, JSON.stringify({ version: STATE_VERSION, seen }, null, 2))
    return true
  } catch {
    return false
  }
}

/**
 * 创建自动领取控制器。
 *
 * @param {{
 *   pool: import('./pool.js').AccountPool,
 *   client: { mintCaptcha?: () => Promise<{ param: string, region: string }> },
 *   fetchClaimablePlans: (credential: any) => Promise<Array<{ planId: string, campaignId?: string, name?: string }>>,
 *   claimPlan: (credential: any, planId: string, captcha: any) => Promise<{ ok?: boolean, code?: number, alreadyClaimed?: boolean, message?: string }>,
 *   reportMarketingAction?: (credential: any, campaignId: string | undefined, actionType: 'confirm' | 'cancel') => Promise<void>,
 *   reportActivation?: (credential: any) => Promise<void>,
 *   stateFile: string,
 *   log?: (message: string) => void,
 *   now?: () => number,
 * }} deps
 */
export function createAutoClaim(deps) {
  const log = deps.log ?? (() => {})
  const now = deps.now ?? (() => Date.now())
  /** accountId → planId → { code, at }。 */
  const seen = loadAutoClaimState(deps.stateFile)
  /** 跨 tick 的重入保护（tick 可能慢于 interval）。 */
  let running = false
  /** 统计（状态工具观测）。 */
  const stats = { lastRunAt: 0, lastError: null, lastResults: [] }
  /**
   * 运行期开关（面板「自动领取」拨盘）。初值来自 config.autoClaim.enabled，
   * 之后由面板切换并持久化到 settings.json —— 轮询定时器本身一直挂着，
   * `enabled=false` 时 tick 直接空转返回，所以开关是**零成本**的。
   */
  let enabled = deps.enabled === true

  const persist = () => {
    if (saveAutoClaimState(deps.stateFile, seen) === false) {
      log('[auto-claim] ⚠ 状态写盘失败（目录不可写）：重启后可能对同一活动重复 mint captcha')
    }
  }

  /**
   * 跑一轮扫描 + 领取。返回本轮每个账号的结果（供测试与状态工具）。
   *
   * ⚠ 已登录账号 = **用户已授权的推理账号**，但「代替用户领取活动」是另一回事：
   * 自动领取必须由用户显式开启（面板拨盘 / config），所以 `enabled=false`
   * 时这里立刻返回 —— 探测是自动的（`/claimable` 零 captcha），但领取不是。
   *
   * 任何账号的异常都被吞掉并记入 stats —— 轮询任务绝不能把插件打崩。
   */
  async function tick() {
    if (enabled !== true) return []
    if (running === true) return []
    running = true
    const results = []
    try {
      const entries = deps.pool.list({ withCredentials: true }).filter((entry) => entry.enabled === true)
      for (const entry of entries) {
        const accountSeen = (seen[entry.id] ??= {})
        let plans
        try {
          /**
           * 查投放前**先补活跃上报**（`app_launch` + `app_daily_active`）——
           * docs/upstream-protocol.md：不补则 `preview` 恒为空，每日赠送包
           * 永远探测不到，自动领取静默失效。面板与 CLI 路径同款（失败不阻塞）。
           */
          await deps.reportActivation?.(entry.credential)
          plans = await deps.fetchClaimablePlans(entry.credential)
        } catch (error) {
          stats.lastError = `${entry.nickname}: ${error instanceof Error ? error.message : String(error)}`
          results.push({ accountId: entry.id, nickname: entry.nickname, error: stats.lastError })
          continue
        }
        for (const plan of plans) {
          const known = accountSeen[plan.planId]
          if (known !== undefined) {
            const until = Number(known.until)
            /** 1004 冷却到期 → 清记录再探测。终态记录没有 until，一直跳过。 */
            if (known.code !== 1004 || !Number.isFinite(until) || until > now()) continue
            delete accountSeen[plan.planId]
            persist()
          }
          if (typeof deps.client?.mintCaptcha !== 'function') {
            results.push({ accountId: entry.id, planId: plan.planId, skipped: 'captcha 载体不可用' })
            continue
          }
          let captcha
          try {
            captcha = await deps.client.mintCaptcha()
          } catch (error) {
            /** captcha 失败不记 seen：下轮重试（官方同样靠重试消化 CDN 抖动）。 */
            const message = `captcha 产出失败：${error instanceof Error ? error.message : String(error)}`
            results.push({ accountId: entry.id, planId: plan.planId, ok: false, error: message })
            continue
          }
          try {
            const outcome = await deps.claimPlan(entry.credential, plan.planId, captcha)
            const code = outcome.code
            const terminal = TERMINAL_CODES.has(code)
            const cooledDown = code === 1004
            if (terminal === true) {
              accountSeen[plan.planId] = { code, at: now() }
              persist()
            } else if (cooledDown) {
              accountSeen[plan.planId] = { code, at: now(), until: now() + INELIGIBLE_COOLDOWN_MS }
              persist()
            }
            results.push({
              accountId: entry.id,
              nickname: entry.nickname,
              planId: plan.planId,
              ...(plan.name !== undefined ? { name: plan.name } : {}),
              ok: outcome.ok === true,
              ...(code !== undefined ? { code } : {}),
              ...(outcome.alreadyClaimed === true ? { alreadyClaimed: true } : {}),
              ...(outcome.message !== undefined ? { message: outcome.message } : {}),
            })
            log(
              `[auto-claim] ${entry.nickname} × ${plan.planId}${plan.name !== undefined ? `（${plan.name}）` : ''}：` +
              `${outcome.ok === true ? (outcome.alreadyClaimed === true ? '已领过（幂等）' : '成功') : `失败 code=${code}`}` +
              `${terminal === true ? '（已记录，不再重试）' : cooledDown ? '（已记 6 小时冷却，期内不再重试）' : '（未记录，下轮重试）'}`,
            )
            /**
             * confirm 回执纪律（docs/upstream-protocol.md「领取与活动发现」）：
             * **只在 `0`/`1003` 后发** —— 失败时发 = 叫服务端别再投了（白丢机会）；
             * 成功不发 = 服务端重复投放（每轮白烧 captcha）。`outcome.ok` 对真实
             * `claimPlan` 恰好等价于 `code` 为 0/1003；显式比码是为兼容测试替身。
             */
            if (outcome.ok === true || code === 0 || code === 1003) {
              await deps.reportMarketingAction?.(entry.credential, plan.campaignId, 'confirm')
            }
          } catch (error) {
            /** claim 请求本身抛错（网络层）：不记 seen，下轮重试。 */
            const message = error instanceof Error ? error.message : String(error)
            results.push({ accountId: entry.id, planId: plan.planId, ok: false, error: message })
            log(`[auto-claim] ${entry.nickname} × ${plan.planId} 请求异常：${message}`)
          }
        }
      }
      stats.lastRunAt = now()
      stats.lastError = null
      stats.lastResults = results
      return results
    } finally {
      running = false
    }
  }

  return {
    tick,
    /** 运行期开关（面板拨盘 / 管理路由）。返回切换后的状态。 */
    setEnabled(next) {
      enabled = next === true
      log(`[auto-claim] 自动领取${enabled ? '已开启' : '已关闭'}`)
      return enabled
    },
    isEnabled: () => enabled,
    /** 观测值（状态工具）。1004 冷却不算「不会再领」。 */
    stats: () => {
      let terminalCount = 0
      let cooldownCount = 0
      for (const plans of Object.values(seen)) {
        for (const item of Object.values(plans)) {
          if (item?.code === 1004) cooldownCount += 1
          else terminalCount += 1
        }
      }
      return {
        enabled,
        lastRunAt: stats.lastRunAt,
        lastError: stats.lastError,
        lastResultCount: stats.lastResults.length,
        seenCount: terminalCount + cooldownCount,
        terminalCount,
        cooldownCount,
      }
    },
    /** 测试用：直接看 seen。 */
    seenSnapshot: () => JSON.parse(JSON.stringify(seen)),
  }
}
