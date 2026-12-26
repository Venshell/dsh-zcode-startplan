/**
 * 两个 llm 适配器：**原生适配器**（默认）与 **pi-ai 适配器**（可选回落）。
 *
 * ## 为什么是「适配器」而不是代理
 *
 * DSH 里每个请求都由 `ctx.llm` 分派给某个 adapter；adapter 负责把上游 wire 翻成 DSH 的
 * `StreamChunk` 词汇。参考实现（ZCode 插件）是一层本地 HTTP 代理，由 ZCode 自带的
 * Anthropic SDK 解析字节流——DSH 侧没有那条通道，所以这里直接实现 adapter：
 *
 * ```
 * NativeZcodeStartPlanAdapter   ← 推荐：账号池 / captcha / 切号 / 重试 全在本插件内
 * PiAiZcodeStartPlanAdapter     ← 可选：沿用 DSH 的 dsh-llm-pi-ai，本插件只做参数注入
 * ```
 *
 * pi-ai 适配器之所以能工作，是因为它只按「provider 名」路由：`llm-pi-ai` 的
 * `providers` 配置里可以声明任意自定义 provider（`api: anthropic-messages` +
 * `baseURL`），而本插件把自己暴露成 `127.0.0.1:<port>` 上的 Anthropic 兼容端点
 * （`lib/local-endpoint.js`）。两条路共用同一套账号池与 captcha 产出器。
 */

import { AnthropicStreamTranslator } from './stream-translator.js'
import { ZCODE_FALLBACK_MODELS } from './upstream.js'
import { parsePinnedModelId } from './pinned-model.js'
import { scrubFailureChunk } from './fallback.js'

/** 从上游模型目录构造 DSH 的 `LlmModelInfo`。 */
export function toModelInfo(provider, model) {
  const info = {
    provider,
    id: model.id,
    name: model.name ?? model.id,
    inputModalities: model.supportsImage === false ? ['text'] : ['text', 'image'],
    context: { contextWindow: model.contextWindow ?? 1_000_000 },
    defaultMaxTokens: model.maxTokens ?? 32_768,
  }
  if (typeof model.description === 'string' && model.description.length > 0) {
    /** 宿主 `listModels` 允许可选的 string description（模型选择器的说明文字）。 */
    info.description = model.description
  }
  if (Array.isArray(model.reasoningLevels) && model.reasoningLevels.length > 0) {
    /**
     * 思考档位。
     *
     * ⚠ 每个 effort **必须同时有非空 `id` 和非空 `name`**，且 `id` 不得重复 ——
     * `dsh-llm` 的 `normalizeModelInfo` 会逐项校验，缺一个字段就抛
     * `INVALID_MODEL_REASONING`（"invalid or duplicate reasoning effort metadata"），
     * 整个模型在宿主里不可用。
     *
     * `name` 用档位 id 的展示名（如 `low` → `Low`）；`id` 原样透传，
     * 因为 `plan-client` 发请求时按上游档位键取值。
     */
    const efforts = []
    const seen = new Set()
    for (const level of model.reasoningLevels) {
      const id = typeof level === 'string' ? level.trim() : ''
      if (id.length === 0 || seen.has(id)) continue
      seen.add(id)
      efforts.push({ id, name: id.charAt(0).toUpperCase() + id.slice(1) })
    }
    if (efforts.length > 0) {
      info.reasoning = {
        efforts,
        ...(typeof model.defaultReasoningLevel === 'string' && model.defaultReasoningLevel.length > 0
          ? { defaultEffort: model.defaultReasoningLevel }
          : {}),
      }
    }
  }
  return info
}

const findModel = (models, id) => models.find((model) => model.id === id)

/**
 * 图片计价的空实现（两个适配器共用）。
 *
 * ⚠ **必须实现**：DSH 0.2.1-rc.3 起，token-meter / 压缩链路会**直接调用**
 * `adapter.imageRequestPricing(provider, model)`（宿主 `ctx.llm` 的转发处
 * 没有可选调用保护），且本文件两个适配器都**不继承宿主基类**（刻意与宿主
 * 版本解耦）——漏掉它在压缩压力判定时抛
 * `adapter.imageRequestPricing is not a function`。
 * 返回 `undefined` = 该路由不声明图片计价（宿主基类的缺省行为）。
 */
function imageRequestPricingDefault(_provider, _model) {
  return undefined
}

/**
 * 图片请求投影的缺省实现（两个适配器共用）。
 *
 * ⚠ **必须实现**：宿主 `LlmAdapter.imageRequestTarget`（0.2.1-rc.3 起就存在，
 * 基类默认实现见 dsh-llm `lib/index.js` 的 `imageRequestTarget(_provider, _model, image)`）
 * 在 CUA / 截图链路里被**无条件直调**——唯一调用方是 `@deepseek-ai/dsh-cua`：
 * `llm.imageRequestTarget(provider, model, image)`，没有可选调用保护。
 * 本插件 `toModelInfo` 对 `supportsImage !== false` 的模型默认声明
 * `['text', 'image']`（内置兜底表里 `GLM-5.3-Flash` 就是 `supportsImage: true`），
 * 所以一旦用户装了 CUA 并把模型切到本渠道，截图动作就是必崩路径：
 * `TypeError: adapter.imageRequestTarget is not a function`（issue #6 缺陷 1）。
 *
 * 形状与宿主基类默认实现逐字一致：保留归一化后的图片尺寸与字节量
 * （「不缩放、原样上报」）。
 *
 * ⚠ 字段名必须是 `maxImageBytes` + `imageTargetBytes`：宿主（`dsh-cua` 的截图链路）
 * 把本方法的返回值**原样**作为 `target` 传给 `attachments.readImageRequest(ref, target)`，
 * 所以它必须满足 `dsh-attachment` 的 `ImageRequestTarget` 契约
 * （`validateTarget` 逐个 `checkedInteger`）。此前写成 `maxBytes` 与当时手写的
 * 基类副本同形，但真实基类（dsh-llm `LlmAdapter.imageRequestTarget`）返回的是
 * `maxImageBytes` / `imageTargetBytes` ⇒ 截图链路必然 `INVALID_ATTACHMENT_REF`。
 */
function imageRequestTargetDefault(_provider, _model, image) {
  return {
    width: image.width,
    height: image.height,
    maxImageBytes: image.bytes,
    imageTargetBytes: image.bytes,
  }
}

/**
 * 原生适配器：一次 `stream()` 就是一次 plan-client 调用 + 流翻译。
 *
 * 只实现 DSH `LlmAdapter` 契约里必需的方法（`providerInfo` / `listModels` /
 * `resolveModel` / `stream`）；不 `extends` 具体类，避免与宿主版本耦合。
 *
 * ## 多路由（workbuddy 模式，0.4.0）
 *
 * **一个 adapter 实例服务一整组 provider 路由**：
 *
 * ```
 * zcode-start-plan              ← 统一选号（手动顺序自动换号；可见性可在面板关）
 * zcode-start-plan-acct-<id>    ← 每个启用账号一栏（「ZCode Start Plan · 主号」），
 *                                  请求固定消耗该账号的额度
 * ```
 *
 * 路由可见性照抄 workbuddy 的实证做法（`@venshell/dsh-workbuddy-connect`）：
 * provider **无条件注册**，隐藏一个栏位 = 它的 `listModels` 返回**空数组**
 * （宿主会过滤掉没有模型的分组）—— 登录/开关发生在启动后也不需要重新注册路由，
 * 老会话的路由始终可达。账号增删/启停时由 assemble 用
 * `registerAdapter` 返回的 `handle.replace()` 原子换路由。
 */
export class NativeZcodeStartPlanAdapter {
  #client
  #models
  #provider
  #displayName
  #log
  #pool
  /** 是否为每个启用账号注册独立 provider 栏位（config.accountProviders）。 */
  #accountProviders
  /** 统一选号栏位当前是否可见（面板开关，assemble 持久化）。 */
  #unifiedVisible
  /** 被面板隐藏「模型栏位」的账号 id 集合（栏位路由仍注册，靠空目录隐藏）。 */
  #hiddenAccounts

  /**
   * @param {{
   *   client: import('./plan-client.js').ZcodePlanClient,
   *   models: () => Promise<Array<any>>,
   *   provider?: string,
   *   displayName?: string,
   *   log?: (message: string) => void,
   *   accountProviders?: boolean,
   *   pool?: import('./pool.js').AccountPool,
   * }} options
   */
  constructor(options) {
    this.#client = options.client
    this.#models = options.models
    this.#provider = options.provider ?? 'zcode-start-plan'
    this.#displayName = options.displayName ?? 'ZCode Start Plan（赠送免费 plan）'
    this.#log = options.log ?? (() => {})
    this.#accountProviders = options.accountProviders !== false
    this.#pool = options.pool
    /** 统一选号栏位默认可见；面板开关经 setUnifiedVisible() 翻转。 */
    this.#unifiedVisible = options.unifiedVisible !== false
    this.#hiddenAccounts = new Set(
      Array.isArray(options.hiddenAccounts) ? options.hiddenAccounts.filter((id) => typeof id === 'string') : [],
    )
  }

  /** 面板开关「统一选号」栏位的可见性（重启后由 assemble 恢复）。 */
  setUnifiedVisible(visible) {
    this.#unifiedVisible = visible === true
  }

  /** 面板开关单个账号栏位的可见性（重启后由 assemble 恢复）。 */
  setAccountVisible(accountId, visible) {
    if (visible === true) this.#hiddenAccounts.delete(accountId)
    else this.#hiddenAccounts.add(accountId)
  }

  /** 账号栏位当前是否显示（面板展示与持久化用）。 */
  isAccountVisible(accountId) {
    return !this.#hiddenAccounts.has(accountId)
  }

  /**
   * 派生 provider 名与账号 id 的互逆映射。
   *
   * 路由名 = `<统一前缀>-acct-<账号id>`；统一路由本身不可能是账号路由
   * （统一路由名来自 config，账号路由多一段 `-acct-` 且账号 id 是 UUID）。
   */
  static accountRoute(providerBase, accountId) {
    return `${providerBase}-acct-${accountId}`
  }

  static accountIdFromRoute(providerBase, provider) {
    const prefix = `${providerBase}-acct-`
    return typeof provider === 'string' && provider.startsWith(prefix) && provider.length > prefix.length
      ? provider.slice(prefix.length)
      : null
  }

  /**
   * 当前「启用账号 × 基础模型」的钉定路由表。
   *
   * ⚠ 这是**给测试/诊断用的观测面**：运行时真正的路由集合由
   * `assemble.js` 的 `currentRoutes()` **同步**从 `pool.list()` 直接算，
   * 不经过这里（因为要注册/替换路由，且 `pool.list()` 本身是同步的）。
   *
   * 0.10.0 审计：这里曾经是 `async`，但 `pool.list()` 是同步的 —— 返回 Promise
   * 对任何「同步取路由集合」的调用方都是陷阱（`.filter` 直接抛
   * `routes.filter is not a function`）。改回同步。
   */
  accountRoutes() {
    if (this.#accountProviders !== true || this.#pool === undefined) return []
    return this.#pool.list().filter((entry) => entry.enabled === true).map((entry) => ({
      provider: NativeZcodeStartPlanAdapter.accountRoute(this.#provider, entry.id),
      accountId: entry.id,
      nickname: entry.nickname,
    }))
  }

  providerInfo(provider) {
    const accountId = NativeZcodeStartPlanAdapter.accountIdFromRoute(this.#provider, provider)
    if (accountId !== null) {
      const account = this.#pool?.get(accountId)
      const nickname = account?.nickname ?? '已删除的账号'
      return { id: provider, name: `ZCode Start Plan · ${nickname}` }
    }
    return { id: provider, name: this.#displayName }
  }

  /**
   * 重试策略。
   *
   * ⚠ **必须实现**：`ctx.llm.registerAdapter()` 在 `prepareRoutes` 里会**直接调用**
   * `adapter.providerRetryPolicy(provider)`（没有可选调用保护），漏掉它在宿主里报
   * `adapter.providerRetryPolicy is not a function`，整条路由注册失败 ——
   * 表现为「工具注册成功、模型列表里却没有」。
   *
   * 返回 `undefined` 表示用宿主默认策略：本插件的重试已由
   * `plan-client` 按上游错误表（3009 退避 / 3007 换 captcha / 3012 不重试）编排，
   * 不需要宿主再包一层。
   *
   * @param {string} _provider
   * @returns {undefined}
   */
  providerRetryPolicy(_provider) {
    return undefined
  }

  /**
   * 图片计价：见模块级 `imageRequestPricingDefault`（宿主直调契约 + 空实现语义）。
   *
   * @param {string} _provider
   * @param {string} _model
   * @returns {undefined}
   */
  imageRequestPricing(_provider, _model) {
    return imageRequestPricingDefault(_provider, _model)
  }

  /**
   * 图片请求投影：见模块级 `imageRequestTargetDefault`（宿主直调契约 + 逐字同形实现）。
   *
   * ⚠ CUA / 截图链路的**唯一**适配器入口（`dsh-cua` 直调，无可选调用保护）；
   * `GLM-5.3-Flash` 的目录元数据声明了 image 输入，漏实现必崩
   * `TypeError: adapter.imageRequestTarget is not a function`（issue #6 缺陷 1）。
   *
   * @param {string} _provider
   * @param {string} _model
   * @param {{ width: number, height: number, bytes: number }} image
   * @returns {{ width: number, height: number, maxImageBytes: number, imageTargetBytes: number }}
   */
  imageRequestTarget(_provider, _model, image) {
    return imageRequestTargetDefault(_provider, _model, image)
  }

  /**
   * 账号栏位的模型目录：基础模型 × 该账号（description 带额度状态）。
   *
   * 账号已删除/停用时返回空数组 —— 宿主会隐藏没有模型的分组，这正是
   * workbuddy 的可见性机制；路由本身留着，老会话不炸。
   */
  async #accountModels(provider, accountId) {
    const [baseModels, entry] = await Promise.all([this.#models(), Promise.resolve(this.#pool?.get(accountId))])
    if (entry === undefined || entry.enabled !== true) return []
    const now = Date.now()
    return baseModels.map((model) => {
      const limitedUntil = entry.model_rate_limits?.[model.id]
      const limited = typeof limitedUntil === 'number' && limitedUntil > now
      const reset = limited
        ? new Date(limitedUntil).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
        : ''
      const meta = toModelInfo(provider, model)
      return {
        ...meta,
        description: limited
          ? `固定使用「${entry.nickname}」的额度（该模型限流至 ${reset}）`
          : `固定使用「${entry.nickname}」的额度，不自动换号`,
      }
    })
  }

  async listModels(provider) {
    const accountId = NativeZcodeStartPlanAdapter.accountIdFromRoute(this.#provider, provider)
    /** 账号栏位：只列该账号的模型；面板隐藏/停用/删除 = 空目录 = 隐藏该栏位。 */
    if (accountId !== null) {
      if (this.#hiddenAccounts.has(accountId)) return []
      return this.#accountModels(provider, accountId)
    }
    /** 统一栏位：面板关掉 = 空目录 = 宿主隐藏分组（路由保留，老会话不炸）。 */
    if (this.#unifiedVisible !== true) return []
    return (await this.#models()).map((model) => toModelInfo(provider, model))
  }

  async resolveModel(provider, model) {
    const accountId = NativeZcodeStartPlanAdapter.accountIdFromRoute(this.#provider, provider)
    const idPin = parsePinnedModelId(model)
    const lookupId = idPin === null ? model : idPin.baseModelId
    const found = findModel(await this.#models(), lookupId)
    if (found === undefined) return { provider, id: model, name: model }
    const meta = toModelInfo(provider, found)
    /** 0.3.0 的 @acct: 后缀仍原样放行（id 与请求一致是宿主硬契约）。 */
    if (idPin !== null) return { ...meta, id: model }
    return meta
  }

  /**
   * 绑定「精确模型元数据」与「最终派发」。
   *
   * ⚠ **必须实现**：宿主在真正发起请求前调用 `adapter.prepareCall(provider, model, signal)`。
   * 基类 `LlmAdapter` 提供了默认实现，但本适配器**没有 extends 基类**（避免与宿主版本耦合），
   * 所以必须自己补 —— 漏掉它表现为
   * `registration.adapter.prepareCall is not a function`：**选模型即报错**。
   *
   * 语义（与宿主基类一致）：返回的 `model` 是该模型的精确元数据，
   * `stream` 是**同一次准备代际**的流入口。
   *
   * @param {string} provider
   * @param {string} model
   * @param {AbortSignal} [signal]
   */
  async prepareCall(provider, model, signal) {
    return {
      model: await this.resolveModel(provider, model, signal),
      stream: (options) => this.stream(options),
    }
  }

  /**
   * 流式调用。
   *
   * ⚠ 失败以 **terminal `finish` 错误 chunk** 收尾（DSH 契约：每次流恰好一个终止 chunk），
   * 而不是抛异常 —— 抛异常会让 agent-loop 把整步标成插件崩溃。
   *
   * @param {any} options DSH GenerateOptions
   */
  stream(options) {
    const adapter = this
    return (async function* () {
      const provider = options.provider ?? adapter.#provider
      const translator = new AnthropicStreamTranslator()
      let failure
      try {
        /** 钉定 id 解析回基础模型查元数据（plan-client 内部同样会解析）。 */
        const idPin = parsePinnedModelId(options.model)
        const lookupId = idPin === null ? options.model : idPin.baseModelId
        const resolved = findModel(await adapter.#models(), lookupId)
        const result = await adapter.#client.call({
          options: { ...options, provider },
          /** 账号栏位 → 路由级钉定；@acct: 后缀由 plan-client 自己解析。 */
          pinnedAccountId: NativeZcodeStartPlanAdapter.accountIdFromRoute(adapter.#provider, provider) ?? undefined,
          model: resolved,
          maxTokens: options.maxTokens,
          signal: options.signal,
          onRetry: (info) => adapter.#log(`[zcode] 重试（${info.reason}，第 ${info.attempt + 1} 次）：${info.message}`),
        })

        /** ① 先消费判定阶段缓冲的事件（含首个内容帧），② 再接续剩余流。 */
        for (const event of result.head) {
          for (const chunk of translator.push(event)) yield chunk
        }
        if (result.decoder !== undefined) {
          for (;;) {
            const next = await result.decoder.read()
            if (next.done === true) break
            for (const chunk of translator.push(next.value)) yield chunk
          }
        }
      } catch (error) {
        failure = {
          code: error?.code ?? 'PROVIDER_ERROR',
          message: error instanceof Error ? error.message : String(error),
        }
        adapter.#log(`[zcode] 调用失败（${failure.code}）：${failure.message}`)
      }

      if (failure !== undefined) {
        /**
         * 终止失败块：**先过脱敏闸**（`fallback.js`），再交给宿主。
         *
         * issue #2 的教训：任何一条把上游原文直接送往聊天记录的路径，
         * 都会让用户看到「另一个通道」的业务文案（厂商名、soft_rate、原始 JSON），
         * 排查方向当场被带偏。这里的分支同样可能带出上游文本（黑洞里的原句、
         * 翻译器的失败原因），所以统一走 `scrubFailureChunk` —— code 保真，
         * message 中性，完整原因只留在上方的 `#log`。
         */
        yield { type: 'usage', usage: { inputTokens: 0, outputTokens: 0 } }
        yield scrubFailureChunk({
          type: 'finish',
          reason: { kind: 'error', failure },
        })
        return
      }
      if (translator.error !== undefined) {
        for (const chunk of translator.finish()) yield scrubFailureChunk(chunk)
        return
      }
      for (const chunk of translator.finish()) yield scrubFailureChunk(chunk)
    })()
  }
}

/**
 * pi-ai 回落适配器：只提供 provider 元数据，真正的 wire 由 `dsh-llm-pi-ai` 负责。
 *
 * 使用条件：profile 里同时启用 `llm-pi-ai`，并给它声明本插件暴露的 provider：
 *
 * ```yaml
 * - id: llm-pi-ai
 *   name: '@deepseek-ai/dsh-llm-pi-ai'
 *   config:
 *     providers:
 *       zcode-start-plan:
 *         displayName: ZCode Start Plan
 *         api: anthropic-messages
 *         baseURL: http://127.0.0.1:17899
 *         apiKeyEnv: ZCODE_START_PLAN_LOCAL_TOKEN
 *         models: [{ id: GLM-5.3-Flash, name: GLM-5.3-Flash }]
 * ```
 *
 * ⚠ 选它就意味着**放弃**本插件的切号/自动 captcha（那些在原生适配器里），
 * 只保留「本地端点 + captcha 产出」；默认配置里它是关的。
 */
export class PiAiZcodeStartPlanAdapter {
  #models
  #displayName

  constructor(options) {
    this.#models = options.models
    this.#displayName = options.displayName ?? 'ZCode Start Plan（pi-ai 路由）'
  }

  providerInfo(provider) {
    return { id: provider, name: this.#displayName }
  }

  /**
   * 重试策略。
   *
   * ⚠ **必须实现**：`ctx.llm.registerAdapter()` 在 `prepareRoutes` 里会**直接调用**
   * `adapter.providerRetryPolicy(provider)`（没有可选调用保护），漏掉它在宿主里报
   * `adapter.providerRetryPolicy is not a function`，整条路由注册失败 ——
   * 表现为「工具注册成功、模型列表里却没有」。
   *
   * 返回 `undefined` 表示用宿主默认策略：本插件的重试已由
   * `plan-client` 按上游错误表（3009 退避 / 3007 换 captcha / 3012 不重试）编排，
   * 不需要宿主再包一层。
   *
   * @param {string} _provider
   * @returns {undefined}
   */
  providerRetryPolicy(_provider) {
    return undefined
  }

  /**
   * 图片计价：见模块级 `imageRequestPricingDefault`（宿主直调契约 + 空实现语义）。
   *
   * @param {string} _provider
   * @param {string} _model
   * @returns {undefined}
   */
  imageRequestPricing(_provider, _model) {
    return imageRequestPricingDefault(_provider, _model)
  }

  /**
   * 精确模型元数据：宿主 `resolveModelInfoFor` 会**直接调用**
   * `adapter.resolveModel(provider, model)`（无可选调用保护），漏掉它是
   * 潜在的 `TypeError`（issue #6 缺陷 1 的同型问题）。回落适配器的目录
   * 就是 `models()` 表：查得到给完整元数据，查不到按宿主基类默认形状
   * 返回 `{ provider, id, name }`（与 `prepareCall` 的兜底一致）。
   *
   * @param {string} provider
   * @param {string} model
   */
  async resolveModel(provider, model) {
    const found = findModel(await this.#models(), model)
    return found === undefined ? { provider, id: model, name: model } : toModelInfo(provider, found)
  }

  /**
   * 图片请求投影：见模块级 `imageRequestTargetDefault`（宿主直调契约 + 逐字同形实现）。
   *
   * ⚠ 回落适配器同样要补（issue #6 缺陷 1）：宿主在 CUA / 截图链路直调
   * `adapter.imageRequestTarget(...)`，且 `listModels` 走同一个 `toModelInfo`
   * —— 只要目录声明了 image 输入，漏实现就是必崩路径。
   *
   * @param {string} _provider
   * @param {string} _model
   * @param {{ width: number, height: number, bytes: number }} image
   * @returns {{ width: number, height: number, maxImageBytes: number, imageTargetBytes: number }}
   */
  imageRequestTarget(_provider, _model, image) {
    return imageRequestTargetDefault(_provider, _model, image)
  }

  async listModels(provider) {
    return (await this.#models()).map((model) => toModelInfo(provider, model))
  }

  /**
   * 绑定「精确模型元数据」与「最终派发」。
   *
   * ⚠ 必须实现：宿主在真正发起请求前调用 `adapter.prepareCall(provider, model, signal)`；
   * 漏掉它表现为 `registration.adapter.prepareCall is not a function`（选模型即报错）。
   * 本回落适配器不自己发流（由 `dsh-llm-pi-ai` 负责），故 `stream` 交回宿主默认路径。
   *
   * @param {string} provider
   * @param {string} model
   * @param {AbortSignal} [signal]
   */
  async prepareCall(provider, model, signal) {
    const found = findModel(await this.#models(), model)
    const resolved = found === undefined ? { provider, id: model, name: model } : toModelInfo(provider, found)
    return { model: resolved, stream: undefined }
  }
}

/** 兜底模型表。 */
export { ZCODE_FALLBACK_MODELS }
