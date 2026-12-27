/**
 * 插件入口：把「ZCode 赠送免费 plan」接进 DSH 的 `llm` 服务。
 *
 * ## 装配（顺序不可乱）
 *
 * ```
 * 解析配置 → 异步建资源（账号库 / 账号池 / captcha 产出器 / plan 客户端 / 可选本地端点）
 *   → 同步注册 llm 适配器（路由名 = config.provider，默认 zcode-start-plan）
 *   → 同步注册状态工具
 *   → 就绪后向 ctx 发出 `llm/adapters-updated`，让模型选择器立刻刷新
 * ```
 *
 * ## 为什么「注册」必须同步
 *
 * `ctx.effect(fn)` 要求 `fn` 同步返回 disposer；在异步函数里调用 `ctx.effect` 会拿到
 * 一条**未挂到 fiber** 的注册 —— 热重载或禁用插件后路由不会被撤销，表现为
 * 「插件已禁用，模型却还在选择器里且每次调用都失败」。故异步部分只负责**建资源**，
 * 注册统一放在同步入口里做。
 *
 * ## 与其他 llm 插件的关系
 *
 * 只要 `config.provider` 不与 `llm-pi-ai` / `llm-deepseek` 的路由重名就不会冲突。
 * 重名时 `registerAdapter` 抛 `DUPLICATE_ADAPTER`：这里捕获并降级为「只提供状态工具」，
 * 不让整个 fiber 崩掉（其余模型仍可正常服务）。
 */

import { assemble } from './lib/assemble.js'
import { LOGIN_CHANNELS } from './lib/upstream-api.js'

/** 插件名（Cordis 用它标识 fiber）。 */
export const name = 'zcode-start-plan'

/**
 * 依赖的服务。
 *
 * ⚠ 宿主 ctx 是沙箱 façade：**只有这里列出的服务才会挂到 ctx 上**，
 * 少写一个，`apply` 里一碰就抛 `cannot get property "X" without inject`，
 * 整个插件静默失效（宿主只往 stderr 打一条 warning，打包态下看不到）。
 *
 * - `llm`   注册 provider 适配器（本插件的主用途）
 * - `tools` 注册 `zcode_start_plan_status` 状态工具
 * - `webServer` 注册账号池管理路由（Web UI 面板的数据通道；**可选增强**）
 * - 定时器服务每小时清理过期的「账号×模型」限流标记（**可选增强**，见下）
 *
 * 图片输入**不**走 inject：cordis 的 inject 是硬依赖（声明的服务缺席时整个
 * fiber 挂起，插件完全不加载）。附件服务经沙箱 façade 的 `ctx.get('attachments')`
 * 探测（宿主允许未声明查询），缺席时图片消息降级为占位文本，主功能不受影响。
 *
 * ⚠ **`webServer` 也不能进硬 inject**（0.4.4 的教训，两个方向都错）：
 * - 写进 `inject` → headless profile 没有该服务时整个插件 fiber 挂起，连模型都没了；
 * - **从 facade 上探测**（`ctx.webServer` / `ctx.get('webServer')`）→ 宿主只挂
 *   **声明过的**服务，未声明即拿不到，路由静默不注册（面板永远 404，日志零输出）。
 *
 * 正解是 cordis 的**可选注入**：`ctx.inject(['webServer'], (webCtx) => …)`。
 * 服务**出现时**回调才跑、**消失时**回调里登记的 effect 自动撤销，缺服务也不挂 fiber。
 *
 * ⚠ **定时器服务也不能进硬 inject**（#32）：宿主 0.3 线把它注册为 `timer`，
 * 0.4.0-rc.1 起改名为 `std:timer`（`cordis-plugin-timer@1.4.0`）。硬声明
 * `timer` 时新宿主上整个 fiber 挂在 `pending (waiting for service: timer)`，
 * 插件完全不激活；硬声明 `std:timer` 则反过来挂死旧宿主。故两个名字都走
 * 可选注入（`assemble.js` 里 `ctx.inject(['std:timer'], …)` 与
 * `ctx.inject(['timer'], …)`，谁先出现用谁），缺席只丢定期清理与自动领取
 * 轮询，模型接入不受影响。
 * 故 inject 里只留「缺了整个插件就没意义」的两个服务。
 */
export const inject = ['llm', 'tools']

const PROVIDER = 'zcode-start-plan'

/** 默认配置（每个字段都能由 profile 的 cordis.patch.yml 覆盖）。 */
const DEFAULT_CONFIG = Object.freeze({
  /** DSH 里的路由名；模型选择器里显示为 `<displayName>`。 */
  provider: PROVIDER,
  displayName: 'ZCode Start Plan（赠送免费 plan）',
  /**
   * 暴露给 DSH 的模型列表（1.0.7 起默认 **`'auto'`**）。
   *
   * - `'auto'`（默认）：跟随上游全集 —— `client/configs → builtinModels` 目录
   *   ∪ `billing/balances → show_name` 权益模型。目录与权益不同步（GLM-5.4 只
   *   在权益里出现），交集式白名单会把新模型永久挡在选择器外面。
   * - 显式字符串数组：白名单语义（与目录求交集；交集为空时回退全量，
   *   与 1.0.6 行为一致）。想在 UI 里藏掉某些模型时用。
   */
  models: 'auto',
  /**
   * 为每个启用账号注册一个独立的 provider 栏位（像 workbuddy 一样一栏一个
   * 账号，路由名 `<provider>-acct-<账号id>`、显示名「ZCode Start Plan · 昵称」），
   * 选中即只消耗该账号的额度，不自动换号。关闭后只有统一选号栏位。
   * （0.3.0 的 `pinnedAccounts` 同义更名，旧值仍被接受。）
   */
  accountProviders: true,
  /**
   * 统一选号的取号顺序（0.7.0）：
   * - 'expiry'（默认）：**快过期的先用** —— 先吃快过期账号的额度，减少到期作废的浪费；
   * - 'manual'：按面板「使用」置顶的顺序（0.6.x 的旧行为）。
   * 两种策略下钉定栏位都固定吃指定账号，不受影响。
   */
  selectionOrder: 'expiry',
  /**
   * 上游**首内容超时**（毫秒，issue #4）。
   *
   * 请求发出后这么久还没见到第一个内容事件 → 判定「上游不再出流」（额度用尽后
   * 本渠道的典型形态：HTTP 200 + 一个永不产出内容的 SSE 流），中止并按 `TIMEOUT`
   * 分类，让宿主/回退链路立刻改道。
   *
   * ⚠ 必须显著小于宿主的单次超时（实测 ~300s），否则宿主的超时先落地，
   * 分类变成笼统的 `PROVIDER_ERROR`，「额度用尽」这个真因被完全掩盖。
   * 默认 90s；设 0 或负数则回落默认值。
   */
  headTimeoutMs: 90_000,
  /**
   * 流内读超时（毫秒）：**已经有内容之后**，两个事件之间允许的最大静默。
   *
   * 长思考 / 长工具参数需要宽裕，所以它比 `headTimeoutMs` 大得多（默认 180s）。
   */
  readTimeoutMs: 180_000,
  /** 上游模型目录缓存时长（毫秒）。 */
  modelCacheMs: 10 * 60_000,
  /** 数据目录（空 = ~/.dsh/zcode-start-plan）。 */
  dataDir: '',
  /**
   * 登录渠道：`cn`（智谱国内站 bigmodel.cn）或 `intl`（Z.AI 国际站 z.ai）。
   *
   * 两条渠道**协议完全一致**，只是 `provider` 与授权站点不同：
   * 国内账号用 `cn`，国际账号用 `intl`。账号池可以同时容纳两边登录进来的账号
   * （每条凭据都记着自己的 `login_channel`，推理走同一个 zcode-plan 端点）。
   *
   * 这个配置只影响「在 DSH 里发起登录」的场景；用 CLI 登录时以 `--channel` 为准。
   */
  channel: 'cn',
  captcha: Object.freeze({
    /** 'cdp' = 用宿主 Electron 产出（默认）；'manual' = 由人工粘贴 param（见 CLI）。 */
    mode: 'cdp',
    /**
     * 宿主调试端口（captcha 载体用）。
     *
     * 宿主必须显式以 `--remote-debugging-port=<同值>` 启动；DSH 桌面端有
     * **单实例锁**，旧实例还在时再启动只会聚焦旧窗口、参数被丢弃。
     * 改这个值时要同步设环境变量 ZCODE_START_PLAN_CDP_PORT。
     */
    debugPort: 9229,
    /** captcha 页面 origin（必须是真实 https origin，否则二次 mint 必失败）。 */
    origin: 'https://zcode.z.ai/',
  }),
  endpoint: Object.freeze({
    /** 是否启动本地 Anthropic 兼容端点（仅 `llm-pi-ai` 回落路线需要）。 */
    enabled: false,
    port: 17_899,
  }),
  /**
   * 本地 **OpenAI 兼容端点**（0.9.0）：`/v1/chat/completions` + `/v1/models`。
   *
   * 让任意 OpenAI 兼容客户端（Codex / Cline / Continue / 自写脚本）用
   * `baseURL = http://127.0.0.1:<port>/v1` + 插件生成的 apiKey 消耗账号池额度。
   * 与 `endpoint`（Anthropic 格式）是**并列的两个出口**，可同时开。
   *
   * ⚠ 默认可写：apiKey 持久化在 dataDir 的 `openai-api-key`（形态固定为
   * `randomBytes(32).toString('base64url')`），文件损坏时**报错而不静默换 key**
   * —— 静默换会让所有已配置的客户端突然 401 且用户无从判断。
   */
  openaiGateway: Object.freeze({
    enabled: false,
    port: 17_900,
  }),
  /**
   * 自动领取营销活动（0.6.0）。
   *
   * 开启后定时扫 `/api/v1/marketing/touch`（官方活动发现端点，GET、零 captcha）；
   **发现新的 `plan_id` 才 mint captcha 领取**，`0`（成功）/`1003`（已领过）/
   * `1005`（领完）记入已见集合并不再重试。`1004` 只记 6 小时冷却，到期再试。
   */
  autoClaim: Object.freeze({
    /** 是否开启自动领取。 */
    enabled: false,
    /** 扫描间隔（毫秒）；下限 5 分钟（营销投放官方约 10 分钟一刷）。 */
    intervalMs: 30 * 60_000,
  }),
  /** 是否注册 `zcode_start_plan_status` 工具。 */
  statusTool: true,
})

/**
 * 深合并默认值（只做一层嵌套：够用且不易写错）。
 *
 * ⚠ `models` 只在**未写**（undefined/null）时补默认值；写了但类型不对
 * （例如 `models: "GLM"`）必须原样保留，让 `validateConfig` 报错 ——
 * 若在这里悄悄替换成默认值，非法配置就会被静默接受。
 */
export function resolveConfig(raw) {
  const src = raw !== null && typeof raw === 'object' ? raw : {}
  const out = { ...DEFAULT_CONFIG, ...src }
  out.captcha = { ...DEFAULT_CONFIG.captcha, ...(src.captcha ?? {}) }
  out.endpoint = { ...DEFAULT_CONFIG.endpoint, ...(src.endpoint ?? {}) }
  out.openaiGateway = { ...DEFAULT_CONFIG.openaiGateway, ...(src.openaiGateway ?? {}) }
  out.autoClaim = { ...DEFAULT_CONFIG.autoClaim, ...(src.autoClaim ?? {}) }
  if (src.models === undefined || src.models === null) out.models = 'auto'
  else if (src.models === 'auto') out.models = 'auto'
  else if (Array.isArray(src.models)) out.models = src.models.length > 0 ? src.models.slice() : 'auto'
  /** 0.3.0 的 `pinnedAccounts` 同义更名：旧名仍被接受，新名优先。 */
  if (src.accountProviders === undefined && typeof src.pinnedAccounts === 'boolean') {
    out.accountProviders = src.pinnedAccounts
  }
  return out
}

/**
 * Config 契约：**零依赖的 schemastery 兼容 schema**。
 *
 * ## 为什么必须"长得像 schemastery"
 *
 * DSH 用 `isNativeConfigSchema(config)` 判定一行能否进配置目录：
 * `Symbol.for('schemastery') === true` + string `type` + object `meta`。
 * 不属于 native 就得到 `status: 'unsupported'`，于是设置页不可编辑、
 * **provider 也进不了模型选择器**（选择器按配置目录解析 provider）。
 *
 * ## 为什么不直接 `import '@deepseek-ai/schemastery'`
 *
 * `plugin_manager` 用**软链**安装 bundle（`link:`），插件的 `index.js` 实际运行在
 * 源码目录，那里解析不到 profile 的 `node_modules` —— 一旦顶层静态 import 就
 * `ERR_MODULE_NOT_FOUND`，模块加载失败，`apply` 永不执行：表现为
 * "行状态 schema、插件列表可见，但工具与模型全都没有"（本仓库真实踩过）。
 *
 * 官方标准也明确：Host-only bundle 不需要运行时依赖。
 * 故这里手写一个**最小兼容对象**：属性名与判据完全一致，求值语义与 schemastery
 * 的 `Schema(...)` 调用一致（返回补全默认值后的配置，非法值抛错）。
 */
const SCHEMASTERNY_SYMBOL = Symbol.for('schemastery')

/**
 * 构造一个 schemastery 兼容的 object schema。
 *
 * @param {(value: any) => any} validate 校验并补全默认值；非法值应抛错
 * @param {Record<string, any>} fields 字段名 → 该字段的默认值（供文档/投影使用）
 */
function makeConfigSchema(validate, fields) {
  const schema = (value) => validate(value ?? {})
  Object.defineProperty(schema, SCHEMASTERNY_SYMBOL, { value: true, enumerable: false })
  Object.defineProperty(schema, 'type', { value: 'object', enumerable: true })
  Object.defineProperty(schema, 'meta', { value: { default: {}, ...fields }, enumerable: true })
  /** Standard Schema 兼容层：让不认识 schemastery 的消费者也能校验。 */
  Object.defineProperty(schema, '~standard', {
    value: {
      version: 1,
      vendor: 'dsh-zcode-startplan',
      validate: (value) => {
        try {
          return { value: validate(value ?? {}) }
        } catch (error) {
          return { issues: [{ message: error instanceof Error ? error.message : String(error) }] }
        }
      },
    },
    enumerable: false,
  })
  return schema
}

/** 单个 `channel` 值是否合法（与运行时归一化共用同一张表）。 */
const isChannelValue = (value) => {
  const raw = String(value ?? '').trim().toLowerCase()
  return raw.length > 0 && Object.values(LOGIN_CHANNELS).some(
    (entry) => entry.provider === raw || entry.aliases.some((alias) => alias.toLowerCase() === raw),
  )
}

/**
 * 校验并补全配置。非法值**抛错**（激活期即失败，不静默降级）。
 *
 * @param {any} value
 */
export function validateConfig(value) {
  const src = value === undefined || value === null ? {} : value
  if (typeof src !== 'object' || Array.isArray(src)) throw new Error('config 必须是对象')

  const out = resolveConfig(src)

  if (typeof out.provider !== 'string' || out.provider.trim().length === 0) {
    throw new Error('config.provider 必须是非空字符串')
  }
  if (out.models !== 'auto' && (!Array.isArray(out.models) || !out.models.every((id) => typeof id === 'string'))) {
    throw new Error('config.models 必须是 "auto" 或字符串数组')
  }
  if (typeof out.accountProviders !== 'boolean') {
    throw new Error('config.accountProviders 必须是布尔值')
  }
  if (out.selectionOrder !== 'expiry' && out.selectionOrder !== 'manual') {
    throw new Error('config.selectionOrder 只能是 "expiry"（快过期先用）或 "manual"（手动置顶优先）')
  }
  if (!Number.isInteger(out.modelCacheMs) || out.modelCacheMs < 0) {
    throw new Error('config.modelCacheMs 必须是非负整数')
  }
  /**
   * 超时配置（issue #4）。语义：正整数 = 生效；`0` / 负数 / 缺省 = 回落默认值
   * （见 plan-client 的 `positiveOr`）。只拒绝「明显写错」的形态（字符串 / 小数）。
   */
  if (!Number.isInteger(out.headTimeoutMs)) {
    throw new Error('config.headTimeoutMs 必须是整数（毫秒；≤0 表示使用默认 90000）')
  }
  if (!Number.isInteger(out.readTimeoutMs)) {
    throw new Error('config.readTimeoutMs 必须是整数（毫秒；≤0 表示使用默认 180000）')
  }
  if (!isChannelValue(out.channel)) {
    throw new Error('config.channel 只能是 "cn"（国内智谱）或 "intl"（国际 Z.AI）')
  }

  const { captcha, endpoint } = out
  if (typeof captcha !== 'object' || captcha === null) throw new Error('config.captcha 必须是对象')
  if (captcha.mode !== 'cdp' && captcha.mode !== 'manual') {
    throw new Error('config.captcha.mode 只能是 "cdp" 或 "manual"')
  }
  if (!Number.isInteger(captcha.debugPort) || captcha.debugPort < 1 || captcha.debugPort > 65_535) {
    throw new Error('config.captcha.debugPort 必须是 1-65535 的整数')
  }
  if (typeof captcha.origin !== 'string' || !captcha.origin.startsWith('http')) {
    throw new Error('config.captcha.origin 必须是 http(s) URL')
  }
  if (typeof endpoint !== 'object' || endpoint === null) throw new Error('config.endpoint 必须是对象')
  if (!Number.isInteger(endpoint.port) || endpoint.port < 0 || endpoint.port > 65_535) {
    throw new Error('config.endpoint.port 必须是 0-65535 的整数')
  }
  if (typeof endpoint.enabled !== 'boolean') throw new Error('config.endpoint.enabled 必须是布尔值')
  const openaiGateway = out.openaiGateway
  if (typeof openaiGateway !== 'object' || openaiGateway === null) {
    throw new Error('config.openaiGateway 必须是对象')
  }
  if (!Number.isInteger(openaiGateway.port) || openaiGateway.port < 0 || openaiGateway.port > 65_535) {
    throw new Error('config.openaiGateway.port 必须是 0-65535 的整数')
  }
  if (typeof openaiGateway.enabled !== 'boolean') {
    throw new Error('config.openaiGateway.enabled 必须是布尔值')
  }
  if (typeof out.autoClaim !== 'object' || out.autoClaim === null) throw new Error('config.autoClaim 必须是对象')
  if (typeof out.autoClaim.enabled !== 'boolean') throw new Error('config.autoClaim.enabled 必须是布尔值')
  if (!Number.isInteger(out.autoClaim.intervalMs) || out.autoClaim.intervalMs < 5 * 60_000) {
    throw new Error('config.autoClaim.intervalMs 必须是 ≥ 300000（5 分钟）的整数')
  }
  if (typeof out.statusTool !== 'boolean') throw new Error('config.statusTool 必须是布尔值')

  return out
}

/**
 * Config 契约的默认值投影：**直接引用 `DEFAULT_CONFIG`**，同一组默认值只写一份
 * （此前两处手写字面量，改一处漏一处就会「schema 显示的默认」与「运行时默认」漂移）。
 */
export const Config = makeConfigSchema(validateConfig, {
  provider: DEFAULT_CONFIG.provider,
  displayName: DEFAULT_CONFIG.displayName,
  models: DEFAULT_CONFIG.models === 'auto' ? 'auto' : [...DEFAULT_CONFIG.models],
  accountProviders: DEFAULT_CONFIG.accountProviders,
  selectionOrder: DEFAULT_CONFIG.selectionOrder,
  headTimeoutMs: DEFAULT_CONFIG.headTimeoutMs,
  readTimeoutMs: DEFAULT_CONFIG.readTimeoutMs,
  modelCacheMs: DEFAULT_CONFIG.modelCacheMs,
  dataDir: DEFAULT_CONFIG.dataDir,
  channel: DEFAULT_CONFIG.channel,
  captcha: { ...DEFAULT_CONFIG.captcha },
  endpoint: { ...DEFAULT_CONFIG.endpoint },
  openaiGateway: { ...DEFAULT_CONFIG.openaiGateway },
  autoClaim: { ...DEFAULT_CONFIG.autoClaim },
  statusTool: DEFAULT_CONFIG.statusTool,
})

/**
 * Cordis 插件入口。
 *
 * ## ⚠ 宿主的 `ctx` 是**沙箱 façade**，这是本插件最大的坑
 *
 * 宿主只把 `inject` 声明过的服务挂到 ctx 上。实测（一次性诊断插件）：
 * `Object.keys(ctx)` 只有 `['fiber']`，未声明的服务访问即抛
 * `cannot get property "tools" without inject`，整个 `apply` 失败 ——
 * 而宿主只把它当一条 warning 打到 stderr（打包态被丢弃），
 * 表现为「插件在列表里、Config 是 schema，但工具和模型全都没有」。
 *
 * 因此：**用到哪个服务就必须在 `inject` 里声明**。本插件硬依赖
 * `llm`（注册适配器）、`tools`（状态工具）；`webServer`（账号池管理路由）
 * 与定时器服务（`std:timer` / 旧名 `timer`，定期清理）走可选注入，
 * 服务不可用时只跳过面板路由 / 定期清理，图片降级占位文本。
 * 图片输入的附件服务**刻意不进 inject**（硬依赖会把插件整体挂起），
 * 由 assemble 在建资源时用 `ctx.get('attachments')` 探测。
 *
 * 另外 `ctx.effect` 在沙箱里可用（它不是服务，是 ctx 动词），
 * 而 `ctx.emit` / `ctx.on` / `ctx.setInterval` **不可用** ——
 * 分别改用 `ctx.llm.emitAdaptersUpdated?.()` 与可选注入拿到的
 * 定时器服务的 `interval`（见文件头 #32 那段）。
 *
 * @param {import('@deepseek-ai/cordis').Context} ctx
 * @param {ReturnType<typeof resolveConfig>} rawConfig
 */
export function apply(ctx, rawConfig) {
  const config = resolveConfig(rawConfig)
  const log = (message) => {
    try {
      ctx.logger?.info?.(`[zcode-start-plan] ${message}`)
    } catch {
      // logger 不可用时静默（不要让日志把插件弄崩）。
    }
  }
  const warn = (message) => {
    try {
      ctx.logger?.warn?.(`[zcode-start-plan] ${message}`)
    } catch {
      // 同上。
    }
  }

  const assembled = assemble(ctx, config, { log, warn })
  let adapterRegistered = false
  let disposed = false

  /**
   * 异步建资源；就绪后才注册适配器。
   *
   * 官方标准：每个资源都用 `ctx.effect` 注册并交出 cleanup。
   *   ① 适配器 / 工具 / 定时器 —— 就绪后在 `ctx.effect` 里注册；
   *   ② 账号库 / 端点 / DB 句柄 —— 异步资源，由 `apply` 返回的 cleanup 释放。
   */
  void assembled
    .init()
    .then(() => {
      if (adapterRegistered || disposed) return
      adapterRegistered = true
      ctx.effect(() => {
        const undo = assembled.register()
        return () => {
          if (typeof undo === 'function') undo()
        }
      })
      /**
       * 拓扑变了：让模型选择器重读注册表。
       * ⚠ 沙箱里没有 `ctx.emit`，改用 `ctx.llm.emitAdaptersUpdated?.()`
       * （`dsh-llm` 自己的发布入口，`workbuddy` 插件也是这么用的）。
       */
      try {
        ctx.llm.emitAdaptersUpdated?.()
      } catch {
        // 老版本没有这个方法；选择器下次刷新自然会看到。
      }

      /**
       * 账号面板的管理路由（**可选注入**，见文件头 `inject` 那段）。
       *
       * 必须放在 `init()` 之后：`assembled.register()` 只在资源就绪后才生效，
       * 而回调里登记的 effect 也会随 `webServer` 服务下线自动撤销。
       *
       * ⚠ 单测/假 ctx 上没有 `ctx.inject`（沙箱 façade 逐版本在变），缺了就
       * **明确告警**而不是静默跳过 —— 0.4.4 的「面板永远 404、日志零输出」
       * 正是因为探测失败时静默。
       */
      if (typeof ctx.inject === 'function') {
        ctx.inject(['webServer'], (webCtx) => {
          try {
            assembled.registerManageRoutes(webCtx)
            log('账号面板路由已挂载（/api/zcode-start-plan/*）')
          } catch (error) {
            warn(`管理路由注册失败（账号面板不可用，其它功能不受影响）：${error instanceof Error ? error.message : String(error)}`)
          }
        })
      } else {
        warn('宿主 ctx 上没有 inject：跳过账号面板路由（模型与工具不受影响）')
      }
    })
    .catch((error) => {
      warn(
        `初始化失败（本插件不提供服务，其它模型不受影响）：${error instanceof Error ? error.message : String(error)}`,
      )
    })

  /**
   * 插件级 cleanup（官方标准：`apply` 返回它）。
   */
  return async () => {
    disposed = true
    await assembled.dispose()
  }
}
