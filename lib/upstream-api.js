/**
 * 上游 API 客户端：设备授权登录 / 额度 / 领取 / 模型目录 / captcha 配置。
 *
 * 全部判据来自参考实现的实测：
 * - 登录三段式：`POST oauth/cli/init`（Bearer 是**我们自己生成的会话密钥**）→
 *   浏览器完成授权 → `GET oauth/cli/poll/{id}` 拿 `token` / `user.user_id` / `bigmodel.access_token`；
 * - `device_mid` 自己生成即可（服务端不绑定校验，只需稳定）；
 * - captcha 配置要 `platform=unknown`（`win32`/`windows`/… 一律 400 code 3001）；
 * - 领取前必须补 `app_launch` + `app_daily_active` 上报，否则 preview 恒为空；
 * - `1003` = 已领取过，是**幂等成功**而不是错误。
 */

import {
  ZCODE_BILLING_BALANCE_URL,
  ZCODE_BILLING_CLAIM_URL,
  ZCODE_BILLING_PREVIEW_URL,
  ZCODE_CLIENT_CONFIGS_URL,
  ZCODE_EVENT_REPORT_URL,
  ZCODE_MARKETING_TOUCH_URL,
  ZCODE_OAUTH_CLI_INIT_URL,
  ZCODE_ORIGIN,
  ZCODE_APP_VERSION_FALLBACK,
  ZCODE_FALLBACK_MODELS,
  buildZcodeHeaders,
  generateDeviceMid,
  nextUtc8DayStartMs,
  toEpochMs,
  zcodeCredentialAppVersion,
  zcodeOauthCliPollUrl,
  zcodeVersionGatedAppVersion,
} from './upstream.js'
import { mergeModelSources } from './model-catalog.js'

/** 登录渠道（默认国内站）。 */
export const ZCODE_LOGIN_PROVIDER = 'bigmodel'

/**
 * 两条登录渠道（实测，2026-10-23）。
 *
 * 两者**共用同一套设备授权协议**（同一个 `/api/v1/oauth/cli/init` 与 `poll/{id}`、
 * 相同的响应形状），只在 `provider` 参数与授权站点上不同：
 *
 * | provider | 站点 | authorize_url | 适用 |
 * |---|---|---|---|
 * | `bigmodel` | 国内 智谱 | `bigmodel.cn/login?appId=zcode&redirect=…/callback/bigmodel` | 国内账号 |
 * | `zai` | 国际 Z.AI | `chat.z.ai/api/oauth/authorize?client_id=…&redirect_uri=…/callback/zai` | 国际账号 |
 *
 * ⚠ 非法值会返回 **HTTP 500 `{"code":1000,"msg":"something went wrong"}`**
 * （实测 `z-ai` / `bigmodel-intl` 均如此）—— 所以这里做白名单，不做"猜"。
 */
export const LOGIN_CHANNELS = Object.freeze({
  bigmodel: Object.freeze({
    provider: 'bigmodel',
    aliases: Object.freeze(['bigmodel', 'cn', 'china', 'domestic', '智谱', '国内']),
    label: '智谱（国内站）',
    site: 'bigmodel.cn',
    apiKeyUrl: 'https://bigmodel.cn/usercenter/proj-mgmt/apikeys',
    accountSettingUrl: 'https://bigmodel.cn/',
  }),
  zai: Object.freeze({
    provider: 'zai',
    aliases: Object.freeze(['zai', 'z-ai', 'intl', 'international', 'global', 'global站', '国际', '海外']),
    label: 'Z.AI（国际站）',
    site: 'z.ai',
    apiKeyUrl: 'https://z.ai/manage-apikey/apikey-list',
    accountSettingUrl: 'https://chat.z.ai/',
  }),
})

/** 默认渠道。 */
export const DEFAULT_LOGIN_CHANNEL = 'bigmodel'

/**
 * 把用户输入的渠道名（含别名/中文）归一成 `bigmodel` 或 `zai`。
 *
 * @param {string | undefined | null} input
 * @returns {'bigmodel' | 'zai'}
 */
export function normalizeLoginChannel(input) {
  const needle = String(input ?? '').trim().toLowerCase()
  if (needle.length === 0) return DEFAULT_LOGIN_CHANNEL
  for (const [id, channel] of Object.entries(LOGIN_CHANNELS)) {
    if (id === needle) return /** @type {'bigmodel' | 'zai'} */ (id)
    if (channel.aliases.some((alias) => alias.toLowerCase() === needle)) return /** @type {'bigmodel' | 'zai'} */ (id)
  }
  return DEFAULT_LOGIN_CHANNEL
}

/** 取渠道描述（未知值回退默认）。 */
export function resolveLoginChannel(input) {
  return LOGIN_CHANNELS[normalizeLoginChannel(input)]
}

/** 一次登录尝试的失败原因（人类可读）。 */
export class ZcodeLoginError extends Error {
  constructor(message, kind) {
    super(message)
    this.name = 'ZcodeLoginError'
    this.kind = kind
  }
}

/** fetch + 超时包装（外部输入必须有上限）。 */
async function fetchWithTimeout(fetchImpl, input, init, timeoutMs) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  timer.unref?.()
  try {
    return await fetchImpl(input, { ...init, signal: controller.signal })
  } finally {
    clearTimeout(timer)
  }
}

const num = (value) => (typeof value === 'number' && Number.isFinite(value) ? value : undefined)

/**
 * 发起登录：立刻拿到 `authorize_url`。
 *
 * ⚠ 授权 URL 必须**立刻**返回（浏览器 `window.open` 只在用户手势窗口内有效）。
 *
 * @param {typeof fetch} [fetchImpl]
 * @param {{ appVersion?: string, provider?: string, channel?: string }} [options]
 *   `channel` 是友好名（`cn`/`intl`/`国内`/`国际` 都认），`provider` 是原始值。
 *   两者都给时 `provider` 优先（保持向后兼容）。
 */
export async function startZcodeLogin(fetchImpl = globalThis.fetch, options = {}) {
  const flowSecret = globalThis.crypto.randomBytes ? globalThis.crypto.randomBytes(32).toString('hex') : fallbackSecret()
  const appVersion = options.appVersion ?? ZCODE_APP_VERSION_FALLBACK
  const provider = options.provider ?? resolveLoginChannel(options.channel).provider

  let response
  try {
    response = await fetchImpl(ZCODE_OAUTH_CLI_INIT_URL, {
      method: 'POST',
      headers: {
        /** ⚠ 这里的 Bearer 是**我们自己生成的会话密钥**，不是用户凭据。 */
        Authorization: `Bearer ${flowSecret}`,
        'Content-Type': 'application/json',
        'User-Agent': `ZCode/${appVersion}`,
        'HTTP-Referer': ZCODE_ORIGIN,
        'X-ZCode-App-Version': appVersion,
        'X-Platform': 'win32',
      },
      body: JSON.stringify({ provider }),
      signal: AbortSignal.timeout(30_000),
    })
  } catch (error) {
    throw new ZcodeLoginError(
      `无法连接 ZCode 授权服务：${error instanceof Error ? error.message : String(error)}`,
      'init',
    )
  }

  const text = await response.text().catch(() => '')
  if (!response.ok) {
    /**
     * 非法 provider 会返回 500 code=1000（"something went wrong"）—— 把这句话翻译成
     * 可操作的原因，避免用户以为服务挂了。
     */
    const hint = /code"?\s*:\s*1000/.test(text) || response.status === 500
      ? `；渠道「${provider}」可能不被支持（合法值：bigmodel=国内、zai=国际）`
      : ''
    throw new ZcodeLoginError(`授权初始化失败（HTTP ${response.status}${hint}）：${text.slice(0, 200)}`, 'init')
  }
  let parsed
  try {
    parsed = JSON.parse(text)
  } catch {
    throw new ZcodeLoginError(`授权初始化响应不是 JSON：${text.slice(0, 200)}`, 'init')
  }
  const data = parsed.data
  const flowId = data?.flow_id
  const authorizeUrl = data?.authorize_url
  if (typeof flowId !== 'string' || flowId.length === 0) {
    throw new ZcodeLoginError(`授权初始化响应缺 flow_id：${typeof parsed.msg === 'string' ? parsed.msg : text.slice(0, 160)}`, 'init')
  }
  if (typeof authorizeUrl !== 'string' || !authorizeUrl.startsWith('https://')) {
    throw new ZcodeLoginError('授权初始化响应缺合法的 authorize_url', 'init')
  }
  /** ⚠ 服务端给的是**秒级**时间戳，必须归一再与毫秒比较。 */
  const expiresAt = toEpochMs(typeof data?.expires_at === 'number' ? data.expires_at : 0)
  const rawInterval = typeof data?.poll_interval_sec === 'number' ? data.poll_interval_sec : 2
  const pollIntervalSec = Number.isFinite(rawInterval) && rawInterval >= 1 ? rawInterval : 2
  return { flowId, authorizeUrl, expiresAt, pollIntervalSec, flowSecret }
}

function fallbackSecret() {
  const bytes = new Uint8Array(32)
  globalThis.crypto.getRandomValues(bytes)
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('')
}

/**
 * 轮询一次。
 *
 * ⚠ 网络抖动**不算失败**（返回 pending 让调用方继续轮询）；
 * HTTP 4xx（除 408/429）才是终态失败；5xx 与网络错误继续重试。
 */
export async function pollZcodeLogin(flow, fetchImpl = globalThis.fetch, appVersion = ZCODE_APP_VERSION_FALLBACK) {
  let response
  try {
    response = await fetchImpl(zcodeOauthCliPollUrl(flow.flowId), {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${flow.flowSecret}`,
        'User-Agent': `ZCode/${appVersion}`,
        'HTTP-Referer': ZCODE_ORIGIN,
        'X-ZCode-App-Version': appVersion,
      },
      signal: AbortSignal.timeout(20_000),
    })
  } catch {
    return { kind: 'pending' }
  }

  if (response.status >= 400 && response.status < 500 && response.status !== 408 && response.status !== 429) {
    const text = await response.text().catch(() => '')
    return { kind: 'failed', message: `轮询被拒（HTTP ${response.status}）：${text.slice(0, 200)}` }
  }
  if (!response.ok) return { kind: 'pending' }

  let parsed
  try {
    parsed = await response.json()
  } catch {
    return { kind: 'pending' }
  }
  const data = parsed.data
  if (parsed.code !== 0 || data === undefined || data === null) return { kind: 'pending' }
  const status = typeof data.status === 'string' ? data.status : undefined
  if (status === 'pending') return { kind: 'pending' }
  if (status === 'failed') return { kind: 'failed', message: '用户拒绝了授权或授权失败' }
  if (status !== 'ready') return { kind: 'failed', message: `轮询响应状态无法识别：${String(status)}` }

  /**
   * 容错取值：**两条渠道的字段名不完全一致**（国际站 z.ai 实测不返回
   * `bigmodel.access_token` 之外的同构字段，且 `user_id` 可能落在别的键上）。
   *
   * 判据只看**推理必需**的那两样：`zcode_jwt` 与 `user_id`。
   * `access_token` 是可选的备用身份 —— 缺了不该让登录失败（此前正是因为
   * 把它当成必需字段，国际站授权完成后直接报「缺关键字段」）。
   */
  const pick = (...values) => values.find((value) => typeof value === 'string' && value.length > 0)

  const zcodeJwt = pick(data.token, data.access_token, data.accessToken)
  const userId = pick(data.user?.user_id, data.user?.id, data.user_id, data.userId, data.uid)
  const bigmodelAccessToken = pick(
    data.bigmodel?.access_token,
    data.bigmodel?.accessToken,
    data.bigmodel_access_token,
  )

  if (zcodeJwt === undefined) {
    /**
     * 拿不到 JWT 就真的无法推理 —— 但要把「服务端到底给了什么键」报出来，
     * 否则排查只能靠猜（本次国际站的坑就是这样踩到的）。
     */
    const keys = Object.keys(data ?? {}).join(', ') || '(空)'
    return { kind: 'failed', message: `轮询响应里没有 token（实际字段：${keys}）` }
  }
  if (userId === undefined) {
    /** 没有 user_id 只影响「按账号去重」，不阻塞入池。 */
    return {
      kind: 'ready',
      result: {
        zcodeJwt,
        userId: zcodeJwt.slice(-12),
        displayName: pick(data.user?.name, data.user?.email, data.account?.name) ?? '未命名账号',
        bigmodelAccessToken: bigmodelAccessToken ?? '',
        note: '响应未返回 user_id，已用 JWT 尾段临时作账号标识（无法按账号去重）',
      },
    }
  }

  const displayName =
    pick(data.user?.name, data.user?.email, data.user?.username, data.account?.name) ?? userId
  return { kind: 'ready', result: { zcodeJwt, userId, displayName, bigmodelAccessToken: bigmodelAccessToken ?? '' } }
}

/**
 * 两段式登录：立即返回授权 URL，授权完成由 `result` 兑现。
 *
 * @param {{ fetchImpl?: typeof fetch, appVersion?: string, signal?: AbortSignal, now?: () => number, sleep?: (ms: number) => Promise<void>, channel?: string, provider?: string }} [options]
 */
export async function beginZcodeLogin(options = {}) {
  const fetchImpl = options.fetchImpl ?? globalThis.fetch
  const appVersion = options.appVersion ?? ZCODE_APP_VERSION_FALLBACK
  const now = options.now ?? (() => Date.now())
  const sleep = options.sleep ?? ((ms) => new Promise((resolve) => {
    const timer = setTimeout(resolve, ms)
    timer.unref?.()
  }))
  const channelId = normalizeLoginChannel(options.provider ?? options.channel)

  const flow = await startZcodeLogin(fetchImpl, { appVersion, channel: channelId })
  const result = (async () => {
    const deadline = flow.expiresAt > 0 ? flow.expiresAt : now() + 600_000
    for (;;) {
      if (options.signal?.aborted === true) throw new ZcodeLoginError('登录已取消', 'cancelled')
      if (now() >= deadline) throw new ZcodeLoginError('授权超时（请重新发起登录）', 'timeout')
      const outcome = await pollZcodeLogin(flow, fetchImpl, appVersion)
      if (outcome.kind === 'ready') {
        return {
          zcode_jwt: outcome.result.zcodeJwt,
          /** ⚠ 自己生成（服务端不绑定校验）；生成后持久化，登录一次即固定。 */
          device_mid: generateDeviceMid(),
          user_id: outcome.result.userId,
          bigmodel_access_token: outcome.result.bigmodelAccessToken,
          account_label: outcome.result.displayName,
          app_version: appVersion,
          /** 记下这条凭据来自哪条渠道（国内/国际），便于状态展示与排查。 */
          login_channel: channelId,
          source: 'plugin',
        }
      }
      if (outcome.kind === 'failed') throw new ZcodeLoginError(outcome.message, 'denied')
      await sleep(Math.max(1, flow.pollIntervalSec) * 1_000)
    }
  })()
  return { loginUrl: flow.authorizeUrl, result, channel: LOGIN_CHANNELS[channelId] }
}

/**
 * 查该账号**已领取**的 plan 记录（`billing/balance` 的 `data.plans[]`）。
 *
 * ## 为什么需要（2026-10-31 实测）
 *
 * 服务端行为：**领取成功后 `marketing/touch` 不再给该账号投放**（deliveries 变空）。
 * 只看投放的话，已领账号显示「无可领」、未领账号显示「可领」——面板参差不齐。
 * 领取记录在这里可查，用来给已领活动回填「已领取」标记与元数据。
 *
 * ## 数据形状（2026-11-03/07 原始响应实测）
 *
 * ```
 * data.plans[]: { plan_id, name: "ZCODE WEEKEND BUILD", status: "active",
 *                 starts_at(s), ends_at(s), priority,
 *                 entitlements: [{ show_name: "GLM-5.3-Flash", unit_type: "token",
 *                                  grant_units, effective_at(s) }] }
 * data.balances[]: 到账后的额度桶（expires_at(s)）
 * ```
 *
 * ## ⚠ 历史教训：不要发明上游没有的字段
 *
 * 曾有一版实现扫「`data.plans[]` + `data.pending[]`」并把 camelCase
 * （`planId/grantUnits`）也当上游形态处理 —— 那是把**插件自己派生的**
 * `balance.pending`（`fetchBalance` 从 entitlements 算出的未生效额度，见 0.4.7）
 * 误当成上游字段所致。上游 `billing/balance` **没有**顶层 `pending`。
 * 「已领未生效」的判据是：entitlements 的 `effective_at`（**秒**）晚于
 * `server_time`（秒），归一用 `toEpochMs`。
 *
 * ⚠ 多条 entitlement 按 unit_type 求和（与 0.6.x「1024 活动两条 entitlement
 * 少报 2 亿」的教训一致：不同单位不混加，宁可少报）。
 * ⚠ 名称取 plan 行的 `name`（活动名，如 "ZCODE WEEKEND BUILD"）；
 * `show_name` 是模型名（GLM-5.3-Flash），语义不同不要混用。
 *
 * @param {any} credential
 * @param {typeof fetch} [fetchImpl]
 * @returns {Promise<Map<string, { plan_id: string, claimed: true, name?: string,
 *   unitType?: string, grantUnits?: number, effectiveAt?: number, expiresAt?: number,
 *   pending: boolean, priority?: number, status?: string }>>}
 *   已领取 plan 的元数据（查询失败 = 空 Map，不抛）。
 *   与余额共用重试：429 / 空壳先再试，避免一次限流被当成「没有领取记录」。
 */

/** 余额请求次数。429 / 空壳 / 网络抖动时多试几次，成功就用真实余额。 */
const BALANCE_FETCH_ATTEMPTS = 3

/**
 * 第 n 次失败后的等待：1.5s、3s，再加 0–250ms。
 * 面板按账号并行拉余额，固定间隔会让重试落在同一时刻，把 429 再打满。
 */
function balanceRetryDelayMs(attempt) {
  return attempt * 1_500 + Math.floor(Math.random() * 251)
}

/**
 * 一份真正的余额文档，而不是限流空壳。
 *
 * 空壳包括缺 `data`、`data: null`、数组/数字/字符串，以及没有任何
 * `balances` / `plans` / `displayMode` 的 `{}`。这些要重试，不能收成剩余 0。
 * `balances: []` 和真实的 0 额度桶是「用尽」，留在文档里。
 */
function isBalanceDocument(data) {
  if (data === null || typeof data !== 'object' || Array.isArray(data)) return false
  if (typeof data.displayMode === 'string' && data.displayMode.length > 0) return true
  return Array.isArray(data.balances) || Array.isArray(data.plans)
}

/**
 * 拉 billing/balance 的 `data`。
 *
 * 非 2xx、JSON 坏掉、以及不是余额文档的 `data` 会重试。
 * 三次都只拿到 HTTP 响应 → `undefined`（拿不到 ≠ 用光了）。
 * 三次都在网络层抛错 → 抛出最后一次错误。
 * 中途有过 HTTP 响应、后面又抛错 → `undefined`，不把限流伪装成剩余 0。
 */
async function fetchBalanceDocument(credential, fetchImpl, timeoutMs, attemptsOverride) {
  /**
   * 轮数可覆盖（1.0.8）：模型目录不要面板那套 3 轮退避预算，见 `fetchEntitledModels`。
   * 只接受 >=1 的整数，脏值一律回落到默认值（不能变成 0 轮 = 一次都不试）。
   */
  const attempts = Number.isInteger(attemptsOverride) && attemptsOverride >= 1
    ? attemptsOverride
    : BALANCE_FETCH_ATTEMPTS
  let sawResponse = false
  let lastError
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      const response = await fetchWithTimeout(fetchImpl, ZCODE_BILLING_BALANCE_URL, {
        method: 'GET',
        headers: buildZcodeHeaders(credential, { authorization: `Bearer ${credential.zcode_jwt}` }),
      }, timeoutMs)
      sawResponse = true
      if (response.ok) {
        let parsed
        try {
          parsed = await response.json()
        } catch {
          parsed = undefined
        }
        if (isBalanceDocument(parsed?.data)) return parsed.data
      }
    } catch (error) {
      lastError = error
    }
    if (attempt < attempts) {
      await new Promise((resolve) => setTimeout(resolve, balanceRetryDelayMs(attempt)))
    }
  }
  if (sawResponse === false && lastError !== undefined) throw lastError
  return undefined
}

export async function fetchClaimedPlans(credential, fetchImpl = globalThis.fetch) {
  try {
    const data = await fetchBalanceDocument(credential, fetchImpl, 20_000)
    if (data === undefined) return new Map()
    const serverTimeSec = num(data?.server_time) ?? Math.floor(Date.now() / 1000)
    const out = new Map()
    const rows = Array.isArray(data?.plans) ? data.plans : []
    for (const row of rows) {
      if (row === null || typeof row !== 'object') continue
      const planId = typeof row.plan_id === 'string' ? row.plan_id.trim() : ''
      if (planId.length === 0) continue
      /** 同 unit_type 求和；不同单位不混加（宁可少报）。effective_at 取最早一条。 */
      let grantUnits
      let unitType
      let effectiveAtSec
      const entitlements = Array.isArray(row.entitlements) ? row.entitlements : []
      for (const ent of entitlements) {
        if (ent === null || typeof ent !== 'object') continue
        const units = num(ent.grant_units)
        const type = typeof ent.unit_type === 'string' && ent.unit_type.length > 0 ? ent.unit_type : undefined
        if (units !== undefined) {
          if (unitType === undefined) unitType = type
          if (type === unitType) grantUnits = (grantUnits ?? 0) + units
        }
        const eff = num(ent.effective_at)
        if (eff !== undefined && (effectiveAtSec === undefined || eff < effectiveAtSec)) effectiveAtSec = eff
      }
      const endsAt = num(row.ends_at)
      const priority = num(row.priority)
      out.set(planId, {
        plan_id: planId,
        claimed: true,
        ...(typeof row.name === 'string' && row.name.length > 0 ? { name: row.name } : {}),
        ...(unitType !== undefined ? { unitType } : {}),
        ...(grantUnits !== undefined ? { grantUnits } : {}),
        ...(effectiveAtSec !== undefined ? { effectiveAt: toEpochMs(effectiveAtSec) } : {}),
        ...(endsAt !== undefined ? { expiresAt: toEpochMs(endsAt) } : {}),
        ...(priority !== undefined ? { priority } : {}),
        /** 「已领未生效」= 生效点还没到（秒级比较，与上游 server_time 同单位）。 */
        pending: effectiveAtSec !== undefined && effectiveAtSec > serverTimeSec,
        ...(typeof row.status === 'string' ? { status: row.status } : {}),
      })
    }
    return out
  } catch {
    return new Map()
  }
}

/**
 * 兼容旧调用方：只要 plan_id 集合。
 * @deprecated 用 {@link fetchClaimedPlans}（它还带回元数据，回填不再丢名称/额度）。
 */
export async function fetchClaimedPlanIds(credential, fetchImpl = globalThis.fetch) {
  const plans = await fetchClaimedPlans(credential, fetchImpl)
  return new Set(plans.keys())
}

/**
 * 查余额。
 *
 * ⚠ `Authorization` 必需（缺则 401）；`X-Device-Mid` 也必需（缺则 400 code 3001）。
 * 企业版不下发额度数字（`displayMode: "enterprise"`）—— 返回 `{enterprise:true}`，
 * **不要**显示成 0（0 是「已用光」的语义）。真实用尽的桶仍是 `remaining: 0`。
 *
 * 429、其它非 2xx、网络错误，以及 HTTP 200 但不是余额文档（缺 `data`、`data: null`、
 * 非对象、或没有 `balances` / `plans` / `displayMode` 的 `{}`）会重试，间隔 1.5s / 3s，
 * 另加最多 250ms 抖动，避免多账号同时重试。
 * 三次都只拿到 HTTP 响应则返回 `undefined`（1.0.1：拿不到 ≠ 用光了）。
 * 三次都在网络层抛错则抛出最后一次错误。
 * 失败路径禁止返回 `{ remaining: 0, total: 0 }`：那会被面板、CLI 和 `/routing`
 * 缓存写成「剩余 0」，并关掉 5 分钟失败退避。
 *
 * @param {any} credential
 * @param {typeof fetch} [fetchImpl]
 * @param {{ attempts?: number }} [options]
 *   `attempts` 覆盖重试轮数（默认 3 = 面板/CLI 的语义）。模型目录路径传 1：
 *   它只要「有哪些模型」，不该为余额接口的抖动白等 4.5 秒退避（1.0.8）。
 */
export async function fetchBalance(credential, fetchImpl = globalThis.fetch, { attempts } = {}) {
  const data = await fetchBalanceDocument(credential, fetchImpl, 30_000, attempts)
  if (data === undefined) return undefined
  return buildBalancePayload(data)
}

/** 从 `data` 组装余额载荷（成功路径；重试循环复用）。 */
function buildBalancePayload(data) {
  if (typeof data.displayMode === 'string' && data.displayMode === 'enterprise') {
    return { enterprise: true, buckets: [], remaining: 0, total: 0 }
  }
  const buckets = []
  for (const item of Array.isArray(data.balances) ? data.balances : []) {
    if (typeof item !== 'object' || item === null) continue
    buckets.push({
      planId: typeof item.plan_id === 'string' ? item.plan_id : undefined,
      showName: typeof item.show_name === 'string' ? item.show_name : undefined,
      unitType: typeof item.unit_type === 'string' ? item.unit_type : undefined,
      totalUnits: num(item.total_units),
      usedUnits: num(item.used_units),
      remainingUnits: num(item.remaining_units),
      availableUnits: num(item.available_units),
      /**
       * ⚠ 上游给的是**秒级**，统一归一到毫秒（与 `pending[].effectiveAt` 同单位）。
       * 不归一会让 `new Date(x)` 落到 1970 年 —— 界面上就是「1970/1/21 到期」。
       */
      expiresAt: toEpochMs(num(item.expires_at) ?? 0),
    })
  }
  /**
   * 未生效的**计划权益**（pending entitlements）。
   *
   * 上游把「已领但还没到点」的额度放在 `plans[].entitlements[]`：
   * `balances` 只列**当前生效**的桶 —— 一个 23 点启用的 3 亿 token 包在 22 点的
   * `balances` 里不存在，于是面板显示 0/0，用户以为领取失败（2026-10-26 实测）。
   * 判据：`effective_at`（秒级）在 `server_time`（缺省取本地现在）之后，
   * 且 `grant_units` 为正数。已生效的 entitlement 不收（balances 已覆盖）。
   */
  const serverNowMs = toEpochMs(num(data.server_time) ?? 0) || Date.now()
  const pending = []
  for (const plan of Array.isArray(data.plans) ? data.plans : []) {
    if (typeof plan !== 'object' || plan === null) continue
    for (const item of Array.isArray(plan.entitlements) ? plan.entitlements : []) {
      if (typeof item !== 'object' || item === null) continue
      const effectiveAtMs = toEpochMs(num(item.effective_at) ?? 0)
      const grantUnits = num(item.grant_units)
      if (effectiveAtMs === 0 || !(grantUnits > 0) || effectiveAtMs <= serverNowMs) continue
      /** 未生效权益的到期时间 = 所属 plan 的 `ends_at`（整份 plan 一起作废）。 */
      const planEndsAtMs = toEpochMs(num(plan.ends_at) ?? 0)
      pending.push({
        planId: typeof plan.plan_id === 'string' ? plan.plan_id : undefined,
        showName: typeof item.show_name === 'string' ? item.show_name : undefined,
        unitType: typeof item.unit_type === 'string' ? item.unit_type : undefined,
        grantUnits,
        effectiveAt: effectiveAtMs,
        ...(planEndsAtMs > 0 ? { expiresAt: planEndsAtMs } : {}),
      })
    }
  }
  pending.sort((a, b) => a.effectiveAt - b.effectiveAt)
  let remaining = 0
  let total = 0
  for (const bucket of buckets) {
    const available = bucket.availableUnits ?? bucket.remainingUnits ?? 0
    remaining += available
    total += bucket.totalUnits ?? 0
  }
  /**
   * 有余额的桶按到期时间升序（面板逐桶画条，每桶带自己的到期时间；
   * 空桶沉底）。顶层 `expiresAt` 保留为「最早到期」的快捷值，兼容旧面板。
   */
  const active = buckets
    .filter((bucket) => (bucket.availableUnits ?? bucket.remainingUnits ?? 0) > 0)
    .sort((a, b) => (a.expiresAt || Infinity) - (b.expiresAt || Infinity))
  const empty = buckets.filter((bucket) => (bucket.availableUnits ?? bucket.remainingUnits ?? 0) <= 0)
  const ordered = [...active, ...empty]
  let expiresAt
  for (const bucket of active) {
    if (Number.isFinite(bucket.expiresAt) && bucket.expiresAt > 0) {
      expiresAt = bucket.expiresAt
      break
    }
  }
  return {
    buckets: ordered,
    remaining,
    total,
    ...(pending.length > 0 ? { pending } : {}),
    ...(expiresAt !== undefined ? { expiresAt } : {}),
    ...(buckets[0]?.showName !== undefined ? { planName: buckets[0].showName } : {}),
  }
}

/** 补客户端活跃信号（不补则 preview 恒为空 plans）。 */
export async function reportActivation(credential, fetchImpl = globalThis.fetch) {
  const appVersion = credential.app_version ?? ZCODE_APP_VERSION_FALLBACK
  /** 两个事件相互独立，并行上报（省一个 RTT；失败不阻塞，下次调用会再补）。 */
  await Promise.all(['app_launch', 'app_daily_active'].map((event) =>
    fetchWithTimeout(fetchImpl, ZCODE_EVENT_REPORT_URL, {
      method: 'POST',
      headers: buildZcodeHeaders(credential, { json: true }),
      body: JSON.stringify({ event, device_mid: credential.device_mid, platform: 'win32', app_version: appVersion }),
    }, 20_000).catch(() => {}),
  ))
}

/**
 * 查当前可领的活动 —— **双来源合并**（0.8.0，对齐参考实现 zcode-upstream.ts 的
 * `fetchAllClaimablePlans`）。
 *
 * ## 为什么要两个来源（参考实现用户报障：1024 活动领不到）
 *
 * | 来源 | 端点 | 实测 |
 * |---|---|---|
 * | 每日赠送 | `GET /billing/preview` | `plans` 里有每日包；1024 活动不在这里 |
 * | **营销投放** | `GET /marketing/touch` | 1024 活动只在这里 |
 *
 * ⚠ **版本门控**：两个请求都必须把 `X-ZCode-App-Version` 抬到 ≥3.16.3 ——
 * `3.14.3` 时投放恒空、claim 回 `1004 no permission`（同账号同头只改版本实测）。
 *
 * ⚠ 顺序与失败隔离：preview 先（主路径），marketing 后（补充，失败降级 `[]`）；
 * 同 planId 以 preview 为准，只把 marketing 的 `campaignId` 补进去（否则领完不回执）。
 *
 * @param {any} credential
 * @param {typeof fetch} [fetchImpl]
 * @returns {Promise<Array<{ planId: string, campaignId?: string, priority: number, name?: string }>>}
 */
export async function fetchClaimablePlans(credential, fetchImpl = globalThis.fetch) {
  const preview = await fetchPreviewPlans(credential, fetchImpl)
  const marketing = await fetchMarketingPlans(credential, fetchImpl)
  const byId = new Map()
  for (const plan of preview) if (!byId.has(plan.planId)) byId.set(plan.planId, plan)
  for (const plan of marketing) {
    const existing = byId.get(plan.planId)
    if (existing === undefined) {
      byId.set(plan.planId, plan)
      continue
    }
    if (existing.campaignId === undefined && plan.campaignId !== undefined) {
      byId.set(plan.planId, { ...existing, campaignId: plan.campaignId })
    }
  }
  return [...byId.values()].sort((a, b) => b.priority - a.priority)
}

/** 每日赠送来源（`/billing/preview`；参考实现实测每日包只在这里）。 */
async function fetchPreviewPlans(credential, fetchImpl) {
  const appVersion = zcodeCredentialAppVersion(credential)
  const url = `${ZCODE_BILLING_PREVIEW_URL}?app_version=${encodeURIComponent(appVersion)}&platform=win32`
  let parsed
  try {
    const response = await fetchWithTimeout(fetchImpl, url, {
      method: 'GET',
      headers: buildZcodeHeaders(credential, { json: false, appVersion }),
    }, 25_000)
    if (!response.ok) return []
    parsed = await response.json().catch(() => undefined)
  } catch {
    return []
  }
  const raw = Array.isArray(parsed?.data?.plans) ? parsed.data.plans : []
  const plans = []
  for (const item of raw) {
    if (typeof item !== 'object' || item === null) continue
    if (typeof item.plan_id !== 'string' || item.plan_id.length === 0) continue
    plans.push({
      planId: item.plan_id,
      priority: num(item.priority) ?? 0,
      ...(typeof item.name === 'string' ? { name: item.name } : {}),
    })
  }
  return plans
}

/**
 * 营销投放来源（`/marketing/touch`）。
 *
 * ⚠ 投送物里的 plan 元数据**镜像多处**（banner 的 background.args、success_popup
 * 的 hero.args 等 —— 参考实现实测），解析必须**递归扫描**整个投送物，
 * 写死按钮路径会在下一次投放改版时静默失效（少报额度、不发回执）。
 */
async function fetchMarketingPlans(credential, fetchImpl) {
  try {
    const response = await fetchWithTimeout(fetchImpl, `${ZCODE_MARKETING_TOUCH_URL}?seq=0`, {
      method: 'GET',
      headers: buildZcodeHeaders(credential, {
        authorization: `Bearer ${credential.zcode_jwt}`,
        json: false,
        /** 版本门控：低版本 → deliveries 恒空（与「没活动」同形）。 */
        appVersion: zcodeVersionGatedAppVersion(credential),
        extra: { 'X-Client-Language': 'zh-CN' },
      }),
    }, 20_000)
    if (!response.ok) return []
    const parsed = await response.json().catch(() => undefined)
    return claimablePlansFromMarketingDeliveries(parsed?.data?.deliveries)
  } catch {
    return []
  }
}

/** 递归扫描深度上限（投送物是服务端可控的任意 JSON，递归必须有界）。 */
const MARKETING_SCAN_MAX_DEPTH = 8

/** 把投送物里 `entitlements[]` 的 `grant_units` 求和（**同 unit_type 才相加**）。 */
function sumMarketingGrantUnits(plan) {
  const raw = plan.entitlements
  if (!Array.isArray(raw)) return {}
  let units = 0
  let unitType
  let saw = false
  for (const item of raw) {
    if (item === null || typeof item !== 'object') continue
    const value = num(item.grant_units)
    if (value === undefined) continue
    const type = typeof item.unit_type === 'string' && item.unit_type.length > 0 ? item.unit_type : undefined
    if (unitType === undefined) unitType = type
    /** 单位不同不混加（宁可少报，也不把 token 与积分加成一个数）。 */
    if (type !== unitType) continue
    units += value
    saw = true
  }
  return saw ? { units, unitType } : { unitType }
}

/**
 * 收集投送物里所有「形如 plan」的对象（按 plan_id 索引）。
 * plan 元数据镜像在投送物多处（参考实现实证），递归找才不会漏。
 */
function collectMarketingPlanMetas(root) {
  const out = new Map()
  const visit = (node, depth) => {
    if (depth > MARKETING_SCAN_MAX_DEPTH || node === null || typeof node !== 'object') return
    if (Array.isArray(node)) {
      for (const item of node) visit(item, depth + 1)
      return
    }
    const planId = node.plan_id
    if (typeof planId === 'string' && planId.length > 0) {
      const meta = out.get(planId) ?? {}
      if (typeof node.name === 'string' && node.name.length > 0) meta.name = node.name
      const priority = num(node.priority)
      if (priority !== undefined && meta.priority === undefined) meta.priority = priority
      const grant = sumMarketingGrantUnits(node)
      if (grant.units !== undefined) {
        meta.grantUnits = grant.units
        meta.unitType = grant.unitType
      }
      out.set(planId, meta)
    }
    for (const value of Object.values(node)) visit(value, depth + 1)
  }
  visit(root, 0)
  return out
}

/**
 * 取投送物里所有按钮：banner 本体 + banner 的 `success_popup` + popup 本体
 * （投放 schema：`resource_position` 二选一，banner 另有 `success_popup`）。
 */
function marketingButtonsOf(delivery) {
  const out = []
  const pushButtons = (value) => {
    if (!Array.isArray(value)) return
    for (const item of value) {
      if (item !== null && typeof item === 'object') out.push(item)
    }
  }
  const banner = delivery.banner
  if (banner !== null && typeof banner === 'object') {
    pushButtons(banner.buttons)
    if (banner.success_popup !== null && typeof banner.success_popup === 'object') {
      pushButtons(banner.success_popup.buttons)
    }
  }
  if (delivery.popup !== null && typeof delivery.popup === 'object') {
    pushButtons(delivery.popup.buttons)
  }
  return out
}

/**
 * 从营销投送物里取出可领 plan（纯函数，便于单测）。
 *
 * 判据是按钮的 action `{type:'claim_zcode_plan', args:{plan_id}}`。
 * ⚠ 其余 action（close / open_url / navigate / copy_text）一律**不是**领取 ——
 * 把 `close` 当领取会对着空 plan_id 发请求。
 */
export function claimablePlansFromMarketingDeliveries(deliveries) {
  if (!Array.isArray(deliveries)) return []
  const plans = []
  const seen = new Set()
  for (const delivery of deliveries) {
    if (delivery === null || typeof delivery !== 'object') continue
    const campaignId = typeof delivery.campaign_id === 'string' && delivery.campaign_id.length > 0
      ? delivery.campaign_id
      : undefined
    const metas = collectMarketingPlanMetas(delivery)
    const fallbackPriority = num(delivery.priority) ?? 0
    for (const button of marketingButtonsOf(delivery)) {
      const action = button?.action
      if (action === null || typeof action !== 'object' || action.type !== 'claim_zcode_plan') continue
      const planId = typeof action.args?.plan_id === 'string' ? action.args.plan_id.trim() : ''
      if (planId.length === 0 || seen.has(planId)) continue
      seen.add(planId)
      const meta = metas.get(planId) ?? {}
      const label = typeof button?.text?.content === 'string' ? button.text.content.trim() : ''
      plans.push({
        planId,
        priority: meta.priority ?? fallbackPriority,
        ...(meta.name !== undefined ? { name: meta.name } : label.length > 0 ? { name: label } : {}),
        ...(meta.grantUnits !== undefined ? { grantUnits: meta.grantUnits, unitType: meta.unitType } : {}),
        ...(campaignId !== undefined ? { campaignId } : {}),
      })
    }
  }
  return plans
}

/**
 * 上报营销投放按钮的点击结果（confirm/cancel）。
 *
 * ⚠ **只在领取成功 / 已领取（code 0 / 1003）后发 `confirm`**（参考实现实证）：
 * 官方 renderer 在动作成功后立刻回报；不回报的后果不是「少了记账」，而是
 * **服务端会继续重复投放同一个 campaign** ⇒ 每轮都为已领的 plan 再烧一次 captcha。
 * ⚠ 失败时**绝不**发（更不发 cancel）—— 那等于告诉服务端「别再给我看了」，
 * 用户会白丢一次领取机会。
 */
export async function reportMarketingAction(credential, campaignId, actionType, fetchImpl = globalThis.fetch) {
  if (typeof campaignId !== 'string' || campaignId.length === 0) return
  if (actionType !== 'confirm' && actionType !== 'cancel') return
  try {
    await fetchWithTimeout(fetchImpl, ZCODE_MARKETING_TOUCH_URL.replace(/\/touch$/, '/touch/action'), {
      method: 'POST',
      headers: buildZcodeHeaders(credential, {
        authorization: `Bearer ${credential.zcode_jwt}`,
        json: true,
        appVersion: zcodeVersionGatedAppVersion(credential),
      }),
      body: JSON.stringify({ campaign_id: campaignId, action_type: actionType }),
    }, 15_000).catch(() => {})
  } catch {
    // 统计上报，失败无关紧要。
  }
}

/**
 * 领取一个 plan。
 *
 * ⚠ captcha **一次性**：每个 plan 都必须重新 mint（复用同一个会得 3007）。
 * ⚠ `1003` = 已领取过，是**幂等成功**而不是错误。
 * ⚠ **版本门控**（0.8.0）：`X-ZCode-App-Version` 必须抬到 ≥3.16.3 ——
 * `3.14.3` 真机实测 `400 / code 1004 "no permission"`，官方文案是
 * 「当前账号或**客户端版本**不满足领取条件」，不抬版本会被误判成账号没资格。
 * ⚠ `code` 必须认**纯数字字符串**（`{"code":"3012"}` 会吃成 undefined 丢掉风控码）。
 */
export async function claimPlan(credential, planId, captcha, fetchImpl = globalThis.fetch) {
  let response
  try {
    response = await fetchWithTimeout(fetchImpl, ZCODE_BILLING_CLAIM_URL, {
      method: 'POST',
      headers: buildZcodeHeaders(credential, {
        authorization: `Bearer ${credential.zcode_jwt}`,
        captcha,
        appVersion: zcodeVersionGatedAppVersion(credential),
      }),
      body: JSON.stringify({ plan_id: planId }),
    }, 60_000)
  } catch (error) {
    return { planId, ok: false, message: error instanceof Error ? error.message : String(error) }
  }
  const text = await response.text().catch(() => '')
  let code
  let message
  try {
    const parsed = JSON.parse(text)
    /** `num()` 只认 number；上游会回字符串 code（"3012"），必须先 Number 化。 */
    code = num(typeof parsed.code === 'string' && /^\d+$/.test(parsed.code) ? Number(parsed.code) : parsed.code)
    message = typeof parsed.msg === 'string' ? parsed.msg : typeof parsed.message === 'string' ? parsed.message : undefined
  } catch {
    message = text.slice(0, 200)
  }
  const alreadyClaimed = code === 1003
  return {
    planId,
    ...(code !== undefined ? { code } : {}),
    ok: response.ok && (code === 0 || alreadyClaimed),
    ...(alreadyClaimed ? { alreadyClaimed } : {}),
    httpStatus: response.status,
    ...(message !== undefined ? { message } : {}),
  }
}

/**
 * `GET /api/v1/client/configs` 的共享缓存（60s TTL，仅缓存成功结果 + in-flight 去重）。
 *
 * captcha 配置与模型目录**是同一端点的两个字段**，此前两条链路各打一次且缓存
 * 互相独立 —— 这里统一成一次请求、一份缓存。缓存键带上 `zcode_jwt` 与
 * `fetchImpl` 身份：不同账号不串味；测试里逐个注入的 mock fetch 也不互相污染。
 * **失败不缓存**（一次网络抖动不该把 sceneId 固化 60 秒）。
 */
const CLIENT_CONFIGS_CACHE_MS = 60_000
const clientConfigsCache = new Map()
const clientConfigsInflight = new Map()

/** 拉一次 client/configs 原文（不缓存）；非 2xx / 网络错误 → undefined。 */
async function fetchClientConfigsOnce(credential, fetchImpl) {
  const appVersion = credential.app_version ?? ZCODE_APP_VERSION_FALLBACK
  const url = `${ZCODE_CLIENT_CONFIGS_URL}?app_version=${encodeURIComponent(appVersion)}&platform=unknown`
  try {
    const response = await fetchWithTimeout(fetchImpl, url, {
      method: 'GET',
      headers: buildZcodeHeaders(credential, { authorization: `Bearer ${credential.zcode_jwt}`, json: false }),
    }, 20_000)
    if (!response.ok) return undefined
    return await response.json()
  } catch {
    return undefined
  }
}

/** 共享入口：命中缓存或复用在途请求；失败（undefined）不写缓存。 */
function fetchClientConfigs(credential, fetchImpl) {
  /**
   * 缓存/in-flight 去重只对**全局 fetch** 生效：注入的 fetchImpl 几乎都是测试
   * mock，没有稳定可区分的身份标识，按函数名拼 key 会串味 —— 直接透传。
   */
  if (fetchImpl !== globalThis.fetch) return fetchClientConfigsOnce(credential, fetchImpl)
  const key = String(credential?.zcode_jwt ?? '')
  const hit = clientConfigsCache.get(key)
  if (hit !== undefined && Date.now() - hit.at < CLIENT_CONFIGS_CACHE_MS) return hit.promise
  const pending = clientConfigsInflight.get(key)
  if (pending !== undefined) return pending
  const promise = fetchClientConfigsOnce(credential, fetchImpl).then((parsed) => {
    clientConfigsInflight.delete(key)
    if (parsed !== undefined) clientConfigsCache.set(key, { at: Date.now(), promise: Promise.resolve(parsed) })
    return parsed
  })
  clientConfigsInflight.set(key, promise)
  return promise
}

/**
 * 拉服务端下发的 captcha 配置（60 秒 TTL，失败返回 undefined 由调用方回退兜底值）。
 *
 * ⚠ `platform` 必须是 **`unknown`**（实测 win32/win64/windows/electron/desktop/linux 一律 400 code 3001）。
 */
export async function fetchCaptchaConfig(credential, fetchImpl = globalThis.fetch) {
  const parsed = await fetchClientConfigs(credential, fetchImpl)
  if (parsed === undefined) return undefined
  const captcha = parsed.data?.configs?.captcha
  if (captcha === undefined) return undefined
  const { region, prefix, sceneId } = captcha
  if (typeof region !== 'string' || typeof prefix !== 'string' || typeof sceneId !== 'string') return undefined
  return { region, prefix, sceneId }
}

/**
 * 从上游拉模型目录（含上下文窗口、最大输出、思考档位、视觉能力）。
 *
 * ⚠ `builtinModels` 是**对象**（键为序号）；用 Array.isArray 判定会得到假阴性。
 * ⚠ `reasoning.levels` 的键序不是展示序：必须显式排序。
 * ⚠ 只返回 `builtinModels` 里**有完整元数据**的模型。目录外的新模型（GLM-5.4）
 *   不在这里 —— 它由 `draftModelMigration` 与权益桶两条路给出 id，元数据走兜底表
 *   （见 `mergeModelSources` 与 `fetchMigrationHintModels`）。
 */
export async function fetchModels(credential, fetchImpl = globalThis.fetch) {
  const parsed = await fetchClientConfigs(credential, fetchImpl)
  if (parsed === undefined) return undefined
  const raw = parsed.data?.builtinModels
  if (typeof raw !== 'object' || raw === null) return undefined
  const entries = Array.isArray(raw) ? raw : Object.values(raw)
  const models = []
  for (const item of entries) {
    if (typeof item !== 'object' || item === null) continue
    const id = item.modelId ?? item.id
    if (typeof id !== 'string' || id.length === 0) continue
    const contextWindow = num(item.contextWindow)
    const maxCompletionTokens = num(item.maxCompletionTokens ?? item.maxTokens)
    const vision = typeof item.capabilities === 'object' && item.capabilities !== null ? item.capabilities.vision === true : false
    let reasoningLevels
    let defaultReasoningLevel
    if (typeof item.reasoning === 'object' && item.reasoning !== null) {
      const levels = item.reasoning.levels
      if (typeof levels === 'object' && levels !== null) {
        const keys = Object.keys(levels)
        if (keys.length > 0) reasoningLevels = orderReasoningLevels(keys)
      }
      if (typeof item.reasoning.defaultLevel === 'string' && item.reasoning.defaultLevel.length > 0) {
        defaultReasoningLevel = item.reasoning.defaultLevel
      }
    }
    models.push({
      id,
      name: typeof item.name === 'string' && item.name.length > 0 ? item.name : id,
      contextWindow: contextWindow !== undefined && contextWindow > 0 ? contextWindow : 200_000,
      maxTokens: maxCompletionTokens !== undefined && maxCompletionTokens > 0 ? maxCompletionTokens : 32_768,
      supportsImage: vision,
      ...(reasoningLevels !== undefined ? { reasoningLevels } : {}),
      ...(defaultReasoningLevel !== undefined ? { defaultReasoningLevel } : {}),
    })
  }
  return models.length > 0 ? models : undefined
}

/**
 * 从 `client/configs → draftModelMigration` 取**迁移目标模型** id（1.0.8）。
 *
 * ## 为什么这一路值得单独拉
 *
 * 官方客户端在「最新旗舰模型上线」时会下发一条迁移提示：
 *
 * ```json
 * "draftModelMigration": {
 *   "notice": { "zh-CN": "最新旗舰 GLM 模型已上线！" },
 *   "sourceModelIds": ["GLM-5.3-Flash", "GLM-5.3"],
 *   "targetModelId": "GLM-5.4"
 * }
 * ```
 *
 * 这是**目录里唯一能读到 GLM-5.4 的地方**（`builtinModels` 没有它）。此前只靠
 * `billing/balances` 权益桶发现新模型 —— 但权益拉取会失败（429 / 余额接口空壳 /
 * 该账号还没领到那份额度），那时新模型就整个消失，用户明明能对话却选不到。
 *
 * ⚠ 这只是**第三个 id 来源**，权威性低于两侧：目录有完整元数据，权益证明「这个
 * 账号真能用」。所以合并顺序是 目录 → 权益 → 本路（见 `resolveModelCatalog`），
 * 且本路命中与否都要叠加 `whitelist` 过滤。
 * ⚠ 只认 `targetModelId`：`sourceModelIds` 是**被迁移走的旧模型**，把它当可用模型
 * 会凭空多出已经下线的 id。
 *
 * @param {any} credential
 * @param {typeof fetch} [fetchImpl]
 * @returns {Promise<string[]>} 迁移目标模型 id（取不到 = 空数组，不抛）
 */
export async function fetchMigrationHintModels(credential, fetchImpl = globalThis.fetch) {
  const parsed = await fetchClientConfigs(credential, fetchImpl)
  if (parsed === undefined) return []
  const target = parsed.data?.configs?.draftModelMigration?.targetModelId
  if (typeof target !== 'string') return []
  const id = target.trim()
  return id.length > 0 ? [id] : []
}

/** 把档位键排成展示序（不能直接用 JSON 键序）。 */
export function orderReasoningLevels(keys) {
  const order = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']
  const known = order.filter((level) => keys.includes(level))
  const unknown = keys.filter((key) => !order.includes(key))
  return [...known, ...unknown]
}

/**
 * 从权益桶拉**可用模型**（1.0.7）。
 *
 * ## 为什么要单独这一路
 *
 * `client/configs → builtinModels` 是「客户端认识哪些模型」的目录，而
 * `billing/balances → show_name` 是「这个账号实际能用哪些模型」。两者**不同步**：
 * 新模型（GLM-5.4，2026-12-05）先在权益里出现、目录里没有 —— 只看目录的话
 * 用户有 1 亿 GLM-5.4 额度却选不到它。权益是可用性的**真话**。
 *
 * 同名桶按 `available_units` / `total_units` **求和**（多 plan 叠加），
 * 单位不同的桶不合并行（`unitType` 不一致时只保留首个，宁可少报）。
 *
 * @param {any} credential
 * @param {typeof fetch} [fetchImpl]
 * @param {{ attempts?: number }} [options] `attempts` 覆盖余额重试次数（见下）。
 * @returns {Promise<Array<{ id: string, availableUnits?: number, totalUnits?: number, unitType?: string }> | undefined>}
 *   **查询失败 = `undefined`**；「成功但没桶」（企业版 / 真的没额度）= `[]`。
 *
 * ⚠ **失败与空必须分开**（1.0.9）。1.0.8 把两者都压成 `[]`，调用方就无法分辨
 * 「billing 这次没取到」与「这账号确实没有权益桶」。而两者对缓存的意义相反：
 * 前者是**临时**的（过一会儿就好），后者是**真相**（该缩水就缩水）。压平之后
 * `assemble` 只能把「billing 抖动导致的缩水目录」当完整结果缓存 10 分钟 ——
 * 权益-only 模型（目录里没有的那些）被挤出选择器且不恢复。见 `resolveModelCatalog`
 * 的 `entitledOk`，以及 `assemble` 里「不覆盖完整缓存」的判定。
 *
 * ⚠ **目录路径不该承担面板的重试预算**（1.0.8）。`fetchBalance` 对 429 / 空壳 /
 * 网络错误最多试 3 次，间隔 1.5s + 3s（另加抖动）——那是「余额卡片必须显示真数」
 * 的语义。而模型目录只想知道「有哪些模型」：余额接口抖一下，用户就要多等 4.5 秒
 * 才拿到模型列表，甚至超过宿主的 `listModels` 预算。故这里用 `attempts: 1`：
 * 余额拿不到 → 权益那一路为 `undefined` → 迁移提示路仍能保住新模型
 * （见 mergeModelSources）。**失败不重试不缓存**，由调用方的短 TTL 自愈。
 */
export async function fetchEntitledModels(credential, fetchImpl = globalThis.fetch, { attempts } = {}) {
  let balance
  try {
    balance = await fetchBalance(credential, fetchImpl, { attempts })
  } catch {
    /** 网络层抛错 = 没取到（临时），不是「没有权益」。 */
    return undefined
  }
  /** 拿到 HTTP 响应但没有可用的余额文档 = 同样算「没取到」。 */
  if (balance === undefined) return undefined
  /** 企业版没有按模型的桶 —— 这是**成功**结论，不是失败。 */
  if (balance.enterprise === true) return []
  const byId = new Map()
  for (const bucket of balance.buckets ?? []) {
    const id = typeof bucket?.showName === 'string' ? bucket.showName.trim() : ''
    if (id.length === 0) continue
    const key = id.toLowerCase()
    const prev = byId.get(key)
    const available = Number.isFinite(bucket.availableUnits) ? bucket.availableUnits : undefined
    const total = Number.isFinite(bucket.totalUnits) ? bucket.totalUnits : undefined
    if (prev === undefined) {
      byId.set(key, {
        id,
        ...(available !== undefined ? { availableUnits: available } : {}),
        ...(total !== undefined ? { totalUnits: total } : {}),
        ...(typeof bucket.unitType === 'string' && bucket.unitType.length > 0 ? { unitType: bucket.unitType } : {}),
      })
      continue
    }
    if (available !== undefined && prev.availableUnits !== undefined && prev.unitType === bucket.unitType) {
      prev.availableUnits += available
      if (total !== undefined && prev.totalUnits !== undefined) prev.totalUnits += total
    }
  }
  return [...byId.values()]
}

/**
 * 一次性解析**生效模型目录**（目录 ∪ 权益 ∪ 迁移提示 → 合并/过滤），CLI、面板与宿主共用。
 *
 * 返回三路原始数据 + 合并结果，让「模型为什么没出现在选择器里」可以直接对着
 * 上游端点诊断（状态工具/`cli models` 都展示三路，见 model-catalog.js）。
 *
 * ⚠ 三路**并行**拉取且各自失败降级：任何一路挂了都不该让另外两路的有效信息作废。
 * 1.0.8 起多出 `hinted` 一路（`draftModelMigration.targetModelId`）：权益接口挂掉
 * 时它仍能保住新模型（GLM-5.4 在 `builtinModels` 里没有，只在这一路和权益里）。
 *
 * ⚠ `entitledOk`（1.0.9）报告**权益那一路到底取到没有**。它存在的唯一目的，是让
 * 调用方能把「权益数据缺失」与「权益确实为空」区别对待：前者是临时故障，
 * `effective` 此刻只是**纯目录**（权益-only 模型全被挤出），**不得当作完整结果缓存**。
 * `entitled` 仍保持数组形态（失败即空），免得 CLI / 状态工具到处判 undefined。
 *
 * @param {any} credential 账号凭据
 * @param {{ whitelist?: string[] | 'auto', fetchImpl?: typeof fetch }} [options]
 *   `whitelist` = `config.models`；`fetchImpl` 仅用于测试注入（生产走全局 fetch，
 *   顺带吃到 `client/configs` 的 60 秒缓存与 in-flight 去重）。
 * @returns {Promise<{ remote: Array<any>, entitled: Array<any>, hinted: string[], effective: Array<any>, entitledOk: boolean }>}
 */
export async function resolveModelCatalog(credential, { whitelist, fetchImpl = globalThis.fetch } = {}) {
  const [remote, entitledRaw, hinted] = await Promise.all([
    fetchModels(credential, fetchImpl).catch(() => undefined),
    /**
     * ⚠ 目录路径只给余额一次机会（`attempts: 1`）：面板/CLI 需要 3 轮退避来分辨
     * 「429 限流」与「真的用光了」，而模型列表只要 id —— 让用户为余额接口的抖动
     * 多等 4.5 秒（甚至超宿主 listModels 预算）不值得。拿不到就靠迁移提示那一路。
     */
    fetchEntitledModels(credential, fetchImpl, { attempts: 1 }).catch(() => undefined),
    fetchMigrationHintModels(credential, fetchImpl).catch(() => []),
  ])
  /**
   * `undefined`（没取到）与 `[]`（确实没有桶）在这一步分开：合并时两者都当空处理，
   * 但 `entitledOk` 把区别带给调用方 —— 只有它知道要不要缓存这个 `effective`。
   */
  const entitledOk = entitledRaw !== undefined
  const entitled = entitledRaw ?? []
  const effective = mergeModelSources({
    remote,
    entitled,
    hinted,
    whitelist: whitelist === 'auto' || whitelist === undefined ? undefined : whitelist,
    fallback: ZCODE_FALLBACK_MODELS,
  })
  return { remote: remote ?? [], entitled, hinted, effective, entitledOk }
}

export { nextUtc8DayStartMs }
