/**
 * 上游协议常量与请求头构造。
 *
 * 全部取自参考实现 bonus-plan-4-open-zcode（`src/pool/upstream.ts`）的实测结论：
 *
 * | 端点 | 需要 Authorization | 需要 X-Device-Mid |
 * |---|---|---|
 * | GET  /api/v1/zcode-plan/billing/balance | 是（缺则 401） | 是（缺则 400 code 3001） |
 * | GET  /api/v1/zcode-plan/billing/preview   | 否 | 是 |
 * | POST /api/v1/event/report                 | 否 | 是 |
 * | POST /api/v1/zcode-plan/billing/claim     | 是 | 是（另需 captcha 头） |
 * | GET  /api/v1/client/configs               | 是 | 是 |
 * | POST /api/v1/zcode-plan/anthropic/v1/messages | 是（Bearer zcode_jwt） | 是（captcha 视情况） |
 */

import { release as osRelease } from 'node:os'
import { createHmac, randomBytes } from 'node:crypto'

/** ZCode 平台 origin。 */
export const ZCODE_ORIGIN = 'https://zcode.z.ai'

/** 免费额度通道的 Anthropic Messages 端点（推理主链路）。 */
export const ZCODE_PLAN_MESSAGES_URL = `${ZCODE_ORIGIN}/api/v1/zcode-plan/anthropic/v1/messages`

/**
 * 额度余额。
 *
 * 查询串固定 `app_version=4.0.0`：不带它时上游会从 `plans` 里拿掉一部分 plan
 * （含 Start Plan `0817`）。版本门控看的是请求头，查询参数本身用 `4.0.0` 即可。
 * `fetchBalance` 与 `fetchClaimedPlans` 都走这个常量。
 */
export const ZCODE_BILLING_BALANCE_URL = `${ZCODE_ORIGIN}/api/v1/zcode-plan/billing/balance?app_version=4.0.0`

/** 每日赠送来源（0.8.0 双来源合并：每日包只在这里，1024 类活动只在 marketing/touch）。 */
export const ZCODE_BILLING_PREVIEW_URL = `${ZCODE_ORIGIN}/api/v1/zcode-plan/billing/preview`

/**
 * 营销投放查询（活动发现的真实来源，0.6.0）。
 *
 * 官方 `createMarketingTouchService`（3.16.3 反编译实证）：
 * `GET /api/v1/marketing/touch?seq=<n>`，响应的 banner/popup 按钮携带
 * `{type:"claim_zcode_plan", args:{plan_id}}`；点击后
 * `POST /api/v1/marketing/touch/action`（`{campaign_id, action_type}`）。
 */
export const ZCODE_MARKETING_TOUCH_URL = `${ZCODE_ORIGIN}/api/v1/marketing/touch`

/** 领取活动（需要 Authorization + 一次性 captcha）。 */
export const ZCODE_BILLING_CLAIM_URL = `${ZCODE_ORIGIN}/api/v1/zcode-plan/billing/claim`

/** 客户端活跃上报（不补则 preview 恒为空 plans）。 */
export const ZCODE_EVENT_REPORT_URL = `${ZCODE_ORIGIN}/api/v1/event/report`

/** 客户端配置（captcha 配置 + 模型池）。 */
export const ZCODE_CLIENT_CONFIGS_URL = `${ZCODE_ORIGIN}/api/v1/client/configs`

/** 设备授权流：发起。 */
export const ZCODE_OAUTH_CLI_INIT_URL = `${ZCODE_ORIGIN}/api/v1/oauth/cli/init`

/** 设备授权流：轮询。 */
export const zcodeOauthCliPollUrl = (flowId) =>
  `${ZCODE_ORIGIN}/api/v1/oauth/cli/poll/${encodeURIComponent(flowId)}`

/** 客户端版本兜底值（官方 3.14.3 时代的取值；服务端只当展示/统计用）。 */
export const ZCODE_APP_VERSION_FALLBACK = '3.14.3'

/**
 * 构造 ZCode 的来源标识请求头。
 *
 * ## ★ 这些头的值以官方客户端的真实抓包为准（0.8.0 对齐参考实现）
 *
 * 官方 GUI 的一次 `/v1/messages` 带 **18 个头**。此前只发 10 个，且两个值不符：
 * `x-release-channel`（官方 `production`，我们发 `stable`）、`x-platform`
 * （官方 `win32-x64`，我们发 `win32`），并缺 7 个官方每次都带的头：
 * `x-title` / `x-os-version` / `x-zcode-agent` / `x-session-id` /
 * `x-zcode-session-type` / `x-request-id` / `x-zcode-trace-id`。
 * 2026-10-23 上游升级 3.16.3 后 `405 unusual activity` 稳定出现（跨账号跨会话）
 * 而官方客户端正常 ⇒ 头的形状是首要指纹，逐字对齐。
 *
 * ⚠ 会话 id **每账号一个、进程内稳定**（官方每会话一个 uuid；插件没有会话层，
 * 退而求其次按 device_mid 复用 —— 比每请求换新更接近真实客户端。⚠ 不能做成
 * 模块级常量：那样池里所有账号共用一个 session id，上游会把多账号轮换关联成
 * 「同一会话」—— 没有任何真实客户端会产出这种关联）。
 * ⚠ `X-Request-Id` / `X-ZCode-Trace-Id` 每请求新 UUID（官方语义）。
 * ⚠ `X-Device-Mid` 是 billing/* 与推理端点的硬需求（缺则 400 code 3001），
 * 但**不是账号标识**：同一账号重新登录会换一个，去重必须用 `user_id`。
 *
 * @param {{ device_mid: string, app_version?: string }} credential 凭据（或任何带 device_mid 的对象）
 * @param {{ authorization?: string, json?: boolean, captcha?: { param: string, region: string }, extra?: Record<string,string>, authHeader?: string, appVersion?: string }} [options]
 * @returns {Record<string, string>}
 */

/** 使用运行期随机密钥派生设备会话 ID，无需永久保存设备映射。 */
const SESSION_KEY = randomBytes(32)
function zcodeSessionId(deviceMid) {
  const key = typeof deviceMid === 'string' ? deviceMid : ''
  const bytes = createHmac('sha256', SESSION_KEY).update(key).digest().subarray(0, 16)
  bytes[6] = (bytes[6] & 0x0f) | 0x40
  bytes[8] = (bytes[8] & 0x3f) | 0x80
  const hex = bytes.toString('hex')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
}

export function buildZcodeHeaders(credential, options = {}) {
  /**
   * `appVersion` 覆盖（0.8.0）：**只有实测过版本门控的两条路径**（marketing /
   * claim）才显式传 `zcodeVersionGatedAppVersion(credential)`；其余请求用凭据版本。
   * ⚠ 覆盖只影响本次请求头，**不得**改凭据本身。
   */
  const appVersion = options.appVersion ?? credential.app_version ?? ZCODE_APP_VERSION_FALLBACK
  /** 平台三件套（win32 宿主取真值；本插件只跑在 DSH 桌面端 = win32）。 */
  const osVersion = osRelease()
  /** @type {Record<string, string>} */
  const headers = {
    'User-Agent': `ZCode/${appVersion}`,
    'HTTP-Referer': ZCODE_ORIGIN,
    'X-Title': 'Z Code@electron',
    'X-ZCode-App-Version': appVersion,
    'X-Release-Channel': 'production',
    'X-Client-Language': 'zh-CN',
    'X-Client-Timezone': 'Asia/Shanghai',
    'X-Device-Mid': credential.device_mid,
    'X-Platform': 'win32-x64',
    'X-Os-Category': 'windows',
    'X-Os-Version': osVersion,
    'X-ZCode-Agent': 'glm',
    'X-Session-Id': zcodeSessionId(credential.device_mid),
    'X-ZCode-Session-Type': 'other',
    'X-Request-Id': globalThis.crypto.randomUUID(),
    'X-ZCode-Trace-Id': globalThis.crypto.randomUUID(),
    'anthropic-version': '2023-06-01',
  }
  if (options.json !== false) headers['Content-Type'] = 'application/json'
  if (options.authorization !== undefined) headers['Authorization'] = options.authorization
  if (options.authHeader !== undefined) headers['Authorization'] = options.authHeader
  if (options.captcha !== undefined) {
    headers['x-aliyun-captcha-verify-param'] = options.captcha.param
    headers['x-aliyun-captcha-verify-region'] = options.captcha.region
  }
  if (options.extra !== undefined) Object.assign(headers, options.extra)
  return headers
}

/** 生成自用的稳定设备标识。 */
export function generateDeviceMid() {
  return globalThis.crypto.randomUUID()
}

/**
 * 受版本门控的请求该用的 `app_version`：**凭据里的版本与最低版本取较大者**。
 *
 * ⚠ 实测门控：**服务端会随官方客户端版本推进而抬高下限**，旧下限会静默失效。
 *
 * | 观测日 | `GET /marketing/touch` 用什么版本才有投放 |
 * |---|---|
 * | 2026-10 | `3.14.3` → `deliveries: []`；`3.16.2/3.16.3` → 有投放 |
 * | **2026-11-10** | `3.16.3` → `deliveries: []`；**`3.17.2` → 有投放** |
 *
 * 2026-11-10 的同账号同 device_mid 消融（森也 / Venshell / baqkh937 三账号一致）：
 * ```
 * 版本      deliveries
 * 3.16.3    0            ← 旧下限，已失效
 * 3.17.2    1  ★
 * 3.18.0    1  ★          （服务端按 >= 判定，不是精确匹配）
 * ```
 * 这与「面板看不到活动、官方客户端能看到」的现象完全吻合 —— 客户端是 3.17.2。
 *
 * ⇒ **下限必须跟着官方当前版本走**，而不是钉在某个历史值：服务端只认「够新」，
 * 抬到比官方更高不会失效（3.18.0 仍可用），所以宁高勿低。
 *
 * ⚠ **推理路径也走这里**（1.0.6 起，plan-client 传 `appVersion`）。
 * 2026-11-28 抓包消融（zcode_解析结果）修正了 1.0.5 及以前的错误结论：
 * ```
 * 版本      推理端点（官方 system 块齐备时）
 * 3.14.3    HTTP 200 + 64 字节 {"code":0,"msg":"","logid":"..."}  ← 静默丢弃
 * 3.18.2    同上（零内容）
 * 3.19.0    200 text/event-stream  ★ 真实 SSE
 * 4.0.0     200 text/event-stream  ★
 * ```
 * 旧结论「推理路径 3.14.3 可用」是在**没有官方 system 块**的前提下取的，
 * 那时 3012 掩盖了版本门控；两个闸门都补齐后，版本必须 ≥ 3.19.0。
 * 静默丢弃曾被 1.0.5 的「200 但零内容」启发式误判成额度耗尽 —— 这是
 * 「刚领过额度却说额度用完」的真正成因。
 * ⚠ 取较大者（而非恒定值）是向前兼容：更新官方版登录的凭据用它自己的版本。
 */
export const ZCODE_VERSION_GATED_MIN_APP_VERSION = '4.2.0'

/**
 * **运行期**门控版本：允许被 `lib/version-probe.js` 探到的官方最新版抬高。
 *
 * 为什么需要：`ZCODE_VERSION_GATED_MIN_APP_VERSION` 是编译期常量，而服务端的
 * 门控随官方发布推进会再次抬高（3.14.3 → 3.16.3 → 3.17.2 已发生两次）。
 * 让 assemble 在启动/首次领取前调 `setGatedMinAppVersion(await fetchLatestClientVersion())`
 * 把下限抬到官方最新，就不必每次发版手动改常量。
 *
 * ⚠ 只会**抬高**，绝不降低：探测失败（返回 undefined）或探到更旧的版本时保持原值。
 */
let runtimeGatedMin = ZCODE_VERSION_GATED_MIN_APP_VERSION

/** 当前生效的下限（常量 or 探测值，取较大者）。 */
export function currentGatedMinAppVersion() {
  return runtimeGatedMin
}

/**
 * 用探测到的官方版本抬高门控下限。
 * @param {string | undefined} version 官方最新版本；undefined/脏值时忽略
 * @returns {string} 抬高后的下限
 */
export function setGatedMinAppVersion(version) {
  const candidate = typeof version === 'string' ? version.trim() : ''
  if (!/^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/.test(candidate)) return runtimeGatedMin
  if (compareZcodeAppVersion(candidate, runtimeGatedMin) > 0) runtimeGatedMin = candidate
  return runtimeGatedMin
}

/** 测试用：把运行期下限复位到常量。 */
export function resetGatedMinAppVersion() {
  runtimeGatedMin = ZCODE_VERSION_GATED_MIN_APP_VERSION
}

/** 合法版本号形态（major.minor.patch，纯数字、无前导零 —— 脏值会注入请求头）。 */
const ZCODE_APP_VERSION_PATTERN = /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/

/** 点分版本比较（只看数字段，缺失段按 0；非数字段取前导数字）。 */
export function compareZcodeAppVersion(a, b) {
  const segments = (value) =>
    String(value)
      .split('.')
      .map((part) => {
        const match = /^\s*(\d+)/.exec(part)
        return match === null ? 0 : Number(match[1])
      })
  const left = segments(a)
  const right = segments(b)
  const count = Math.max(left.length, right.length)
  for (let index = 0; index < count; index += 1) {
    const l = left[index] ?? 0
    const r = right[index] ?? 0
    if (l !== r) return l < r ? -1 : 1
  }
  return 0
}

/**
 * 门控版本：`app_version` 必须是干净 semver（安全闸 —— 它原样进
 * `User-Agent` / `X-ZCode-App-Version`，`Headers()` 对脏值抛 TypeError），
 * 然后与**当前生效下限**（常量或探测到的官方版本，取较大者）比较。
 *
 * @param {any} credential 账号凭据
 * @param {string} [modelFloor] **分模型**下限（`modelMinAppVersion`，1.0.7）。
 *   新模型可以要求比全局下限更高的版本（GLM-5.4 ≥ 4.0.0，3.19.0 会被静默
 *   丢弃）；只抬高这一个请求，不影响其他模型。
 */
export function zcodeVersionGatedAppVersion(credential, modelFloor) {
  let floor = runtimeGatedMin
  if (typeof modelFloor === 'string' && ZCODE_APP_VERSION_PATTERN.test(modelFloor.trim()) &&
      compareZcodeAppVersion(modelFloor.trim(), floor) > 0) {
    floor = modelFloor.trim()
  }
  const stored = typeof credential?.app_version === 'string' ? credential.app_version.trim() : ''
  if (!ZCODE_APP_VERSION_PATTERN.test(stored)) return floor
  return compareZcodeAppVersion(stored, floor) < 0 ? floor : stored
}

/**
 * **不受门控**的版本：凭据里的干净 semver，拿不到就用兜底值
 * （与门控版的分工：这条给 query/body 里的 `app_version`）。
 */
export function zcodeCredentialAppVersion(credential) {
  const stored = typeof credential?.app_version === 'string' ? credential.app_version.trim() : ''
  return ZCODE_APP_VERSION_PATTERN.test(stored) ? stored : ZCODE_APP_VERSION_FALLBACK
}

/**
 * 把服务端时间戳归一成毫秒。
 *
 * ⚠ 服务端的 `expires_at` 是**秒级**（实测 1790746234）；与 `Date.now()` 直接比会
 * 立即判超时。小于 1e12 视为秒。
 */
export function toEpochMs(value) {
  if (!Number.isFinite(value) || value <= 0) return 0
  return value < 1e12 ? Math.round(value * 1000) : Math.round(value)
}

/** 下一个 UTC+8 零点（毫秒）：免费额度按自然日结算。 */
export function nextUtc8DayStartMs(now = new Date()) {
  const OFFSET = 8 * 60 * 60 * 1000
  const shifted = now.getTime() + OFFSET
  const dayStartShifted = Math.floor(shifted / 86_400_000) * 86_400_000
  return dayStartShifted + 86_400_000 - OFFSET
}

/**
 * 兜底模型表（上游 client/configs 不可达时用；数值抄自实测，不是估值）。
 *
 * ⚠ `reasoningLevels` / `defaultReasoningLevel` 与上游目录一致（2026-10-25 实测）。
 * 缺它们时宿主拿到的模型无思考档位元数据：选档即抛 `UNSUPPORTED_REASONING_EFFORT`
 * （UI 报「不支持当前档位」且无输出）—— 这是 0.3.1 修复前「GLM-5.3 思考等级失效」
 * 的直接成因（目录间歇拉取失败 → 兜底表无档位 → 校验拒绝）。
 *
 * ## `minAppVersion`：**分模型**的推理版本闸门（1.0.7 实测）
 *
 * 版本闸门不只全局一条 —— **新模型可以要求比老模型更高的客户端版本**：
 *
 * | 模型 | 3.19.0 | 3.20.0 | 4.0.0 |
 * |---|---|---|---|
 * | GLM-5.3-Flash | 200 SSE ★ | — | 200 SSE ★（1005 属真实权益，闸门已过） |
 * | GLM-5.4 | **200 + code:0 静默丢弃** | **静默丢弃** | 200 SSE ★ |
 *
 * GLM-5.4 只对 ≥ 4.0.0 生效（2026-12-05 实测，含 3.20.0 消融：仍静默丢弃，
 * 所以边界就是 4.0.0 这一档，不是「稍微再新一点」）。它不在 `client/configs`
 * 的 `builtinModels` 目录里、只在 `billing/balances` 权益桶里出现，所以
 * 「目录没报」≠「不可用」—— 合并逻辑见 `model-catalog.js`。
 *
 * ## `ZCODE_FALLBACK_MODELS` 里 GLM-5.4 的每个字段都是**实测值**，不是估值
 *
 * 目录还没收录它（`builtinModels` 只有 5.3 系），所以元数据无处可拉 ——
 * 唯一能拿到 id 的端点是 `GET /api/anthropic/v1/models`（bigmodel 与 z.ai
 * 都有，返回 13 个模型含 `glm-5.4`），但它只给 `id / display_name / created_at`，
 * **没有**上下文、max_tokens、vision、思考档位，且要求 API Key（我们手里的
 * `zcode_jwt` / `bigmodel_access_token` 过去都是 401）。⇒ 只能硬编码。
 *
 * 2026-12-05 对 `zcode-plan/anthropic/v1/messages` 逐项消融的结果：
 *
 * | 字段 | 实测 | 判据 |
 * |---|---|---|
 * | 可用性 | 4 个账号全部出流 | 每账号 ping 都回 pong |
 * | `minAppVersion` | 4.0.0 | 见上表 |
 * | `supportsImage` | **true** | 渲染数字图：图「7」→答 7，图「3」→答 3；纯文本问同一问题时它明确说「我看不到图片」 |
 * | `maxTokens` | 131072（服务端硬上限） | `max_tokens=200000` 回 `1210 max_tokens参数非法：限制数值范围[1,131072]` |
 * | `contextWindow` | 约 1.0M | 破坏前缀缓存后二分：966238 tokens 通过，再往上 `1261 prompt is too long` |
 * | `reasoningLevels` | 七档全收 | none/minimal/low/medium/high/xhigh/max 各打一次均出流，且 thinking 长度随档位单调递增（none 94 字符 → max 194 字符） |
 *
 * ⚠ 视觉的**判据**要认清：纯色块问「什么颜色」它答错过（红→空、蓝→红、绿→黄），
 * 那是猜的，不能当依据；只有「同一问题换图、输出随之改变」才算真视觉。
 * 别用颜色题复验这个字段。
 *
 * ⚠ `maxTokens` 这里写 **128000** 而不是服务端上限 131072：与官方目录里
 * 其他模型的 `maxCompletionTokens`（同为 128000）对齐。差 3072 个 token
 * 不影响任何真实请求（默认 `max_tokens` 远小于此），但**别再往上写**
 * —— 超过 131072 上游直接 `1210` 拒单。
 *
 * ⚠ `contextWindow` 写 1_000_000 是保守取整（实测通过 966k，再往上才报错）。
 * 它只影响宿主的压缩预算估算，不是准入值。
 */
export const ZCODE_FALLBACK_MODELS = Object.freeze([
  Object.freeze({
    id: 'GLM-5.3-Flash',
    name: 'GLM-5.3-Flash',
    contextWindow: 1_000_000,
    maxTokens: 128_000,
    supportsImage: true,
    reasoningLevels: ['low', 'high', 'max'],
    defaultReasoningLevel: 'max',
    minAppVersion: '3.19.0',
  }),
  Object.freeze({
    id: 'GLM-5.3',
    name: 'GLM-5.3',
    contextWindow: 1_000_000,
    maxTokens: 128_000,
    supportsImage: false,
    reasoningLevels: ['low', 'high', 'max'],
    defaultReasoningLevel: 'max',
    minAppVersion: '3.19.0',
  }),
  Object.freeze({
    id: 'GLM-5.4',
    name: 'GLM-5.4',
    contextWindow: 1_000_000,
    /** 服务端上限 131072；这里对齐官方目录其他模型的 128000（见上方表格注释）。 */
    maxTokens: 128_000,
    /**
     * 实测**有**视觉（2026-12-05）：渲染数字图「7」→ 答 7、「3」→ 答 3，
     * 同一问题不带图时它自己说看不到图片。判据见上方「视觉的判据要认清」。
     * 目录收录后以目录为准自动覆盖。
     */
    supportsImage: true,
    /** 七档全部实测接受，且 thinking 量随档位递增（none → max）。 */
    reasoningLevels: ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'],
    defaultReasoningLevel: 'max',
    minAppVersion: '4.2.0',
  }),
])

/**
 * 查模型的**分模型**推理版本下限（大小写不敏感；剥离 `@acct:` 钉定后缀）。
 *
 * @param {string} model 客户端请求的模型 id（可带钉定后缀）
 * @returns {string | undefined} 下限；未知模型返回 undefined（用全局下限）
 */
export function modelMinAppVersion(model) {
  if (typeof model !== 'string') return undefined
  const at = model.indexOf('@acct:')
  const base = (at === -1 ? model : model.slice(0, at)).trim().toLowerCase()
  if (base.length === 0) return undefined
  const hit = ZCODE_FALLBACK_MODELS.find((entry) => entry.id.toLowerCase() === base)
  return hit?.minAppVersion
}
