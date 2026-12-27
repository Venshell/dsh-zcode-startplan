import { DEFAULT_MEDIA_MODE, isMediaMode, createMediaChoices } from './media-settings.js'
/**
 * 把 `apply` 里「异步就绪 + 注册 + 释放」这三件事收在一处。
 *
 * 拆出来的原因：`ctx.effect` 的回调必须是**同步**的（disposer 由 effect 持有），
 * 而账号库打开（`node:sqlite` 动态 import）和本地端点监听都是异步的。
 * 所以这里用「一次性的 `ctx.on('dispose')` + 惰性就绪」组合，而不是在
 * 异步函数里调 `ctx.effect`（那样拿到的是未挂到 fiber 的注册，热重载后不会被撤销）。
 */

import { copyFileSync, readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { SqliteStore, AccountPool, resolveDbFile, resolveDataDir } from './pool.js'
import { CaptchaMinter } from './captcha/minter.js'
import { ZcodePlanClient } from './plan-client.js'
import { NativeZcodeStartPlanAdapter } from './adapter.js'
import { startLocalEndpoint, resolveEndpointToken, resolvePort } from './local-endpoint.js'
import { startOpenAiGateway } from './openai-gateway.js'
import { loadDistributionKeys, saveDistributionKeys, createDistributionKey, publicDistributionKey } from './distribution-keys.js'
import { fetchBalance, fetchCaptchaConfig, fetchModels, fetchClaimablePlans, claimPlan, reportMarketingAction, reportActivation, resolveModelCatalog } from './upstream-api.js'
import { createAutoClaim } from './auto-claim.js'
import { ZCODE_FALLBACK_MODELS, setGatedMinAppVersion, currentGatedMinAppVersion } from './upstream.js'
import { planCatalogCache } from './model-catalog.js'
import { fetchLatestClientVersion } from './version-probe.js'
import { makeManageRoutes } from './manage-routes.js'

/**
 * 构造「带调试端口启动 DSH」的命令行（供用户**手动**重启时用）。
 *
 * ## 为什么不替用户重启了（0.6.6）
 *
 * 旧实现 spawn 一个 PowerShell 脚本做「杀宿主 → 等它退出 → 拉起新实例」，
 * 还叠加了计划任务、`-ExecutionPolicy Bypass`、隐藏窗口、临时 .cmd 等手段。
 * 这组特征与恶意软件的持久化/提权手法高度重合，**被火绒等 AV 拦截是正确行为**
 * （用户实际遇到了报毒）。
 *
 * 而且技术上也是死路：脚本作为宿主子进程位于宿主的 Job Object 内，
 * 宿主一死脚本被杀（实测日志停在 `forcing pid N` 之后），
 * 能脱离 job 的手段（计划任务）恰恰是 AV 最敏感的那类。
 *
 * 现在改为**只告知、不执行**：返回一条用户可直接复制的命令，
 * 由用户自己退出并重开 DSH。重启本来就是用户的决定，插件不越权。
 *
 * @param {{ debugPort?: number }} options
 * @returns {{ command: string, port: number | null, note: string }}
 */
export function buildRestartCommand(options = {}) {
  const port = Number.isInteger(options.debugPort) && options.debugPort > 0 ? options.debugPort : null
  /** 宿主 exe 的常见位置（按「用户实际安装位置」由近及远探测）。 */
  const candidates = [
    'D:\\software\\dsh\\DeepSeek Harness.exe',
    process.env['LOCALAPPDATA'] ? join(process.env['LOCALAPPDATA'], 'Programs', 'DeepSeek Harness', 'DeepSeek Harness.exe') : '',
    process.env['ProgramFiles'] ? join(process.env['ProgramFiles'], 'DeepSeek Harness', 'DeepSeek Harness.exe') : '',
  ].filter((value) => value.length > 0)
  let exe = candidates.find((value) => {
    try {
      return existsSync(value)
    } catch {
      return false
    }
  })
  /** 探不到就留占位，由用户补全；绝不猜一个会误跑的路径。 */
  if (exe === undefined) exe = '<DeepSeek Harness.exe 的完整路径>'
  /**
   * ⚠ 前缀 `& `（PowerShell 调用运算符）：带引号的路径直接跟参数会被
   * PowerShell 当成「输出字符串」而不是命令（用户实测报
   * 「表达式或语句中包含意外的标记 remote-debugging-port」）。cmd 用户
   * 去掉 `& ` 也能跑（`&` 在 cmd 里只是保留字）。
   */
  const command = port === null ? `"${exe}"` : `& "${exe}" --remote-debugging-port=${port}`
  return {
    command,
    port,
    note:
      port === null
        ? '普通重启（重载插件）。请自行退出并重新打开 DSH。'
        : `要让 captcha 可用，请退出 DSH 后用这条命令重新打开（会开启调试端口 ${port}）。`,
  }
}

/**
 * 装配并返回运行时句柄。
 *
 * @param {import('@deepseek-ai/cordis').Context} ctx
 * @param {any} config 已解析的配置
 * @param {{ log: (message: string) => void, warn: (message: string) => void }} logger
 */
export function assemble(ctx, config, logger) {
  const { log, warn } = logger
  const dataDir = config.dataDir.trim().length > 0 ? config.dataDir.trim() : resolveDataDir(process.env)

  /**
   * 面板开关的持久化（settings.json in dataDir）。
   *
   * 只存「非默认的偏好」，坏文件按默认值处理 —— 一个开关状态不该让插件起不来。
   * 字段：
   * - unifiedModelList：统一选号栏位是否显示（默认 true）；
   * - hiddenModelLists：被隐藏「模型栏位」的账号 id 数组（默认空 = 全显示）；
   * - autoClaim：面板「自动领取」拨盘的最后位置（缺省 = 跟随 config.autoClaim.enabled）。
   */
  const settingsFile = join(dataDir, 'settings.json')
  const mediaChoices = createMediaChoices()
  const settings = { mediaMode: DEFAULT_MEDIA_MODE, unifiedModelList: true, hiddenModelLists: [] }
  try {
    const raw = readFileSync(settingsFile, 'utf8')
    const parsed = JSON.parse(raw)
    if (parsed !== null && typeof parsed === 'object') {
      if (isMediaMode(parsed.mediaMode)) settings.mediaMode = parsed.mediaMode
      if (typeof parsed.unifiedModelList === 'boolean') settings.unifiedModelList = parsed.unifiedModelList
      if (Array.isArray(parsed.hiddenModelLists)) {
        settings.hiddenModelLists = parsed.hiddenModelLists.filter((id) => typeof id === 'string')
      }
      if (typeof parsed.autoClaim === 'boolean') settings.autoClaim = parsed.autoClaim
      if (typeof parsed.openaiGatewayEnabled === 'boolean') settings.openaiGatewayEnabled = parsed.openaiGatewayEnabled
      if (typeof parsed.openaiGatewayLan === 'boolean') settings.openaiGatewayLan = parsed.openaiGatewayLan
    }
  } catch {
    // 没有文件 / 坏 JSON：全按默认值。
  }
  const saveSettings = () => {
    try {
      mkdirSync(dataDir, { recursive: true })
      writeFileSync(settingsFile, JSON.stringify(settings, null, 2))
      return true
    } catch (error) {
      warn(`保存 settings.json 失败（开关状态重启后会丢失）：${error instanceof Error ? error.message : String(error)}`)
    }
  }

  /** 开发开关：面板写入优先，否则跟随 config.openaiGateway.lan。默认关。 */
  const gatewayLanEnabled = (current, resolved) => {
    if (typeof current.openaiGatewayLan === 'boolean') return current.openaiGatewayLan
    return resolved.openaiGateway?.lan === true
  }

  /** 资源句柄（由 `dispose` 统一释放）。 */
  const runtime = {
    pool: undefined,
    store: undefined,
    minter: undefined,
    client: undefined,
    endpoint: undefined,
    ready: false,
    /** 适配器是否真的注册上了（状态工具据此报「为什么模型列表里没有」）。 */
    adapterRegistered: false,
    /** 最近一次致命错误（初始化 / 注册 / 加载）。 */
    error: undefined,
    /** llm 适配器实例（管理路由的可见性开关要用；`register()` 里建立）。 */
    adapter: undefined,
    /** 账号增删/启停/置顶后原子换路由（由 `register()` 里赋值）。 */
    syncAdapterRoutes: undefined,
    /** 自动领取控制器（config.autoClaim.enabled 时建；状态工具观测用）。 */
    autoClaim: undefined,
  }

  /**
   * 模型目录缓存：`{ at, value, degraded }`。
   *
   * `degraded` = 这份目录**缺了权益那一路**（billing 没取到），只可信到短 TTL，
   * 之后必须重试上游。见 `loadModels` 里的缓存策略。
   */
  let modelsCache = { at: 0, value: undefined, degraded: false }

  /** 权益缺失时的缓存寿命：够挡住 listModels 的连续轰击，又能在上游恢复后很快自愈。 */
  const DEGRADED_TTL_MS = 60_000

  /**
   * 目录内容真的变了才通知宿主重拉（模型选择器监听 `llm/adapters-updated`）。
   *
   * ⚠ 不能改用 `syncAdapterRoutes()`（= `registrationHandle.replace()`）：宿主
   * `commitRoutes` 每次都会**无条件**广播，且会先摘掉再装回全部路由。这里要的是
   * 纯通知，故直接用 `ctx.llm.emitAdaptersUpdated`；服务缺席时退回 replace。
   */
  const notifyCatalogChanged = () => {
    try {
      if (typeof ctx.llm?.emitAdaptersUpdated === 'function') {
        ctx.llm.emitAdaptersUpdated()
        return
      }
    } catch (error) {
      warn(`广播模型目录变化失败：${error instanceof Error ? error.message : String(error)}`)
      return
    }
    runtime.syncAdapterRoutes?.()
  }

  const loadModels = async () => {
    /**
     * ⚠ 降级缓存只活 `DEGRADED_TTL_MS`（1.0.9）。完整目录活 `config.modelCacheMs`。
     * 这是**自愈**的关键：权益缺失的目录短命，下一次 `listModels` 就会重试 billing，
     * 上游一恢复就能补回权益-only 模型。
     */
    const ttl = modelsCache.degraded ? Math.min(config.modelCacheMs, DEGRADED_TTL_MS) : config.modelCacheMs
    if (modelsCache.value !== undefined && Date.now() - modelsCache.at < ttl) {
      return modelsCache.value
    }
    /**
     * 兜底表（上游两个端点都不可达时的冷启动目录）。
     * `models: 'auto'`（1.0.7 默认）= 整张兜底表（含 GLM-5.4）；显式数组沿用旧语义。
     */
    const fallback = config.models === 'auto'
      ? ZCODE_FALLBACK_MODELS.map((entry) => ({ ...entry }))
      : config.models.map((id) => {
          const known = ZCODE_FALLBACK_MODELS.find((model) => model.id === id)
          return known ?? { id, name: id, contextWindow: 1_000_000, maxTokens: 32_768, supportsImage: true }
        })
    try {
      const first = runtime.pool?.list({ withCredentials: true })[0]
      if (first?.credential !== undefined) {
        /**
         * 生效目录 = `builtinModels` 目录 ∪ `billing/balances` 权益模型（1.0.7）。
         * 两者不同步：GLM-5.4 只在权益里（2026-12-05 实测），只看目录的话
         * 用户有 1 亿额度却在选择器里看不到它。`config.models: 'auto'`（新默认）
         * 跟随上游全集；显式数组仍是白名单（交集，空则回退全量）。
         *
         * ⚠ **权益取不到 ≠ 权益为空**（1.0.9）。`entitledOk === false` 时 `effective`
         * 只是纯目录，权益-only 模型被挤出——它**不是**一个可信的完整结果。
         * 历史教训（1.0.7/1.0.8）：把这种缩水目录当完整结果缓存 10 分钟，而 UI 只在
         * `adapters-updated` 广播时才重拉 `listModels`，于是模型从选择器里「掉」了
         * 且要重启才会回来。故这里的判据是「**权益取到没有**」，而不是
         * 「新结果比缓存少了几个 id」——后者在冷启动（缓存为空）时恒不成立，
         * 正好漏掉最常见的触发场景。
         */
        const { effective, entitledOk } = await resolveModelCatalog(first.credential, {
          whitelist: config.models === 'auto' ? 'auto' : config.models,
        })
        if (effective !== undefined && effective.length > 0) {
          /**
           * ⚠ 缓存策略交给 `planCatalogCache`（纯函数、可直接单测）：
           * 历史教训（1.0.7/1.0.8）是把**缩水目录**（权益那一路没取到，权益-only
           * 模型被挤出）当完整结果缓存 10 分钟，而 UI 只在 `adapters-updated`
           * 广播时才重拉 `listModels`，于是模型从选择器里「掉」了且要重启才回来。
           * 判据必须是「权益取到没有」——比「新结果比缓存少了几个 id」可靠，
           * 因为后者在冷启动（缓存为空）时恒不成立，正好漏掉最常见的场景。
           */
          const next = planCatalogCache({ effective, entitledOk, fallback, cache: modelsCache })
          if (next.degraded) {
            warn('权益数据没取到（billing 不可达），本次用「目录 + 兜底表」临时顶替，60 秒后重试')
          }
          modelsCache = { at: Date.now(), value: next.value, degraded: next.degraded }
          if (next.notify) notifyCatalogChanged()
          return next.value
        }
      }
    } catch (error) {
      warn(`拉取模型目录失败：${error instanceof Error ? error.message : String(error)}`)
    }
    /**
     * 拉取失败时的次序：**先过期缓存，再兜底表**。
     *
     * ⚠ 不能直接跳兜底表：拉取是间歇性的（网络抖动 / 上游过载），而兜底表若是
     * 旧版（无 `reasoningLevels`）会让宿主抛 `UNSUPPORTED_REASONING_EFFORT` ——
     * 用户此刻选档位就报「不支持当前档位」且无输出（2026-10-25 实测踩坑）。
     * 过期缓存虽旧但元数据结构完整，比兜底表安全；兜底表只给冷启动用。
     * 缓存为 undefined（从未成功过）才落兜底，且缓存兜底值以便下次直接命中过期缓存。
     */
    if (modelsCache.value !== undefined) return modelsCache.value
    modelsCache = { at: Date.now(), value: fallback, degraded: true }
    return fallback
  }

  const dispose = async () => {
    mediaChoices.clear()
    try {
      runtime.minter?.dispose()
    } catch {
      // 已释放。
    }
    try {
      await runtime.endpoint?.close()
    } catch {
      // 已关闭。
    }
    try {
      await runtime.openaiGateway?.close()
    } catch {
      // 已关闭。
    }
    try {
      runtime.store?.close()
    } catch {
      // 已关闭。
    }
  }

  /** 异步初始化（只做「建资源」，不注册任何 fiber 内对象）。 */
  const init = async () => {
    /**
     * ⚠ 用 `dataDir` 解析库路径（而不是只读 `process.env`）：`config.dataDir` 必须真的
     * 决定落盘位置，否则测试/多实例会读写用户的**真实账号库**（本仓库的 apply 单测
     * 就因此读到了真实登录的账号，导致断言随环境漂移）。
     */
    const dbFile = resolveDbFile(process.env, dataDir)
    runtime.store = await new SqliteStore(dbFile)
    if (runtime.store.inMemory === true) {
      warn(
        '账号库落盘失败（目录不可写 / 被占用），已降级为**内存库**：' +
        '本次运行内可用，但重启后账号会消失。请用 config.dataDir 指到一个可写目录，' +
        '或设环境变量 ZCODE_START_PLAN_DATA_DIR。原因：' +
        `${runtime.store.mkdirError instanceof Error ? runtime.store.mkdirError.message : '未知'}`,
      )
    }
    runtime.pool = new AccountPool({ store: runtime.store, log })
    /** 统一选号顺序（0.7.0）：'expiry'（默认，快过期先用）| 'manual'（置顶优先）。 */
    runtime.pool.setSelectionOrder(config.selectionOrder)
    runtime.pool.sweepExpired()

    runtime.minter = new CaptchaMinter({
      debugPort: config.captcha.debugPort,
      origin: config.captcha.origin,
      log,
    })
    /** plan 客户端通过这个钩子拉服务端下发的 captcha 配置（60s TTL 在客户端里）。 */
    runtime.minter.fetchConfig = (credential) => fetchCaptchaConfig(credential)

    runtime.client = new ZcodePlanClient({
      getMediaMode: () => settings.mediaMode,
      mediaChoices,
      pool: runtime.pool,
      minter: runtime.minter,
      log,
      /**
       * 上游黑洞的两个预算（issue #4）：
       * - `headTimeoutMs`：首内容超时（默认 90s）—— 必须早于宿主 ~300s 超时触发，
       *   否则真因（额度用尽 / 不出流）会被宿主的 PROVIDER_ERROR 盖掉；
       * - `readTimeoutMs`：流内静默上限（默认 180s）—— 长思考/长工具参数需要宽裕。
       */
      headTimeoutMs: config.headTimeoutMs,
      readTimeoutMs: config.readTimeoutMs,
      /**
       * 图片输入：宿主把上传图片存进附件库，适配器只收到持久引用；
       * 这里回调取挂载的附件服务（`ctx.get('attachments')`，沙箱 façade 允许
       * 未声明服务的只读查询），plan-client 据此把引用解析成请求字节
       * （官方 `dsh-llm-deepseek` 同款链路）。⚠ 惰性求值：附件服务可能晚于
       * 本插件初始化挂载；缺席（undefined）时图片降级为占位文本。
       */
      resolveAttachments: typeof ctx.get === 'function' ? () => ctx.get('attachments') : undefined,
    })

    /**
     * 版本门控下限：**启动时向官方取最新版本**，避免常量随官方发布过期。
     *
     * 背景：服务端门控已抬高两次（3.14.3 → 3.16.3 → 3.17.2），每次抬高都会让
     * 旧常量失效，表现是「活动存在但 `marketing/touch` 恒空、面板说没活动」。
     * 这里在插件挂载时抓一次官方首页里的发布版本（约 8 秒超时），
     * 取到就抬高下限；取不到就保留内置常量 —— 绝不阻断启动。
     *
     * ⚠ 不 await：抓取失败/慢网不该拖慢插件挂载；门控请求在那里发生时
     * 若探测已完成就用新值，否则用旧值（下次请求自然吃到）。
     */
    void fetchLatestClientVersion()
      .then((version) => {
        if (version === undefined) {
          log(`版本门控下限：官方版本探测失败，沿用 ${currentGatedMinAppVersion()}`)
          return
        }
        const before = currentGatedMinAppVersion()
        const after = setGatedMinAppVersion(version)
        log(
          after === before
            ? `版本门控下限：官方最新 ${version}，沿用 ${after}`
            : `版本门控下限：官方最新 ${version}，已从 ${before} 抬到 ${after}`,
        )
      })
      .catch(() => {
        /* 探测失败无关紧要：内置下限仍然可用。 */
      })

    /**
     * 自动领取控制器 —— **常驻创建**（不再只在 config 开启时建）。
     *
     * 领取的开关是运行期状态（面板「自动领取」拨盘），轮询定时器一直挂着，
     * `enabled=false` 时 tick 空转。初值优先级：
     * `settings.json`（面板最后拨到的位置）> `config.autoClaim.enabled`。
     * 探测（`/claimable`）与开关无关，永远可用。
     */
    runtime.autoClaim = createAutoClaim({
      pool: runtime.pool,
      client: runtime.client,
      enabled: settings.autoClaim === true || config.autoClaim?.enabled === true,
      fetchClaimablePlans,
      claimPlan,
      reportMarketingAction,
      /** 查投放前补活跃信号（docs/upstream-protocol.md：不补则 preview 恒空）。 */
      reportActivation,
      stateFile: join(dataDir, 'auto-claim-state.json'),
      log,
    })
    if (runtime.autoClaim.isEnabled() === true) {
      log(`自动领取已开启（每 ${Math.round(config.autoClaim.intervalMs / 60_000)} 分钟探测并领取新活动）`)
    }

    /**
     * 分发 key（0.9.4）：内存 key 表是**权威**（CRUD 直接改它），文件只是
     * 持久化。用量记账改内存 + 节流落盘（每次请求都写 JSON 会把它变成热点）。
     *
     * ⚠ 文件损坏时 `loadDistributionKeys` **抛错**（不返回空表）：空表 + 下一次
     * 落盘 = 全部 key 被静默清空。这里捕获后把 key 表置空但**锁死写入**
     * （`keysLoadFailed`），网关随之不启动 —— 宁可本次没有网关，也不能覆盖文件。
     */
    let keysLoadFailed = false
    try {
      runtime.distributionKeys = loadDistributionKeys(dataDir, {
        backup: (file) => {
          const stamp = new Date().toISOString().replace(/[:.]/g, '-')
          const target = `${file}.corrupt-${stamp}`
          try {
            copyFileSync(file, target)
            return target
          } catch {
            return undefined
          }
        },
      })
    } catch (error) {
      keysLoadFailed = true
      runtime.distributionKeys = []
      warn(
        `分发 key 读取失败，已停用分发 key 能力且不改写文件（保护已有 key 不被清空）：` +
        `${error instanceof Error ? error.message : String(error)}`,
      )
    }
    /**
     * 旧格式迁移（loadDistributionKeys 给 0.9.6 前的 key 补 id）**立即落盘固化**
     * —— 不写这行的话，迁移结果只活在内存里，每次重启都会给同一把旧 key
     * 换一个新 id（id 就不再「稳定」了）。
     */
    if (!keysLoadFailed) {
      try {
        saveDistributionKeys(dataDir, runtime.distributionKeys)
      } catch (error) {
        warn(`分发 key 迁移落盘失败（不影响本次运行，重启会重新迁移）：${error instanceof Error ? error.message : String(error)}`)
      }
    }
    const persistKeys = () => {
      if (keysLoadFailed) return
      try {
        saveDistributionKeys(dataDir, runtime.distributionKeys)
      } catch (error) {
        warn(`保存分发 key 失败（重启后丢失）：${error instanceof Error ? error.message : String(error)}`)
      }
    }
    let usageDirty = false
    const flushUsage = () => {
      if (!usageDirty) return
      usageDirty = false
      persistKeys()
    }

    if (config.openaiGateway?.enabled === true || settings.openaiGatewayEnabled === true) {
      try {
        runtime.openaiGateway = await startOpenAiGateway({
          port: resolvePort(config.openaiGateway.port),
          host: gatewayLanEnabled(settings, config) ? '0.0.0.0' : '127.0.0.1',
          planClient: runtime.client,
          models: loadModels,
          log,
          /** 分发 key：查表 + 记账（记账节流落盘，1s 合并窗口）。 */
          findDistributionKey: (presented) => {
            flushUsage()
            return runtime.distributionKeys.find((key) => key.token === presented)
          },
          recordUsage: async (distToken, usage) => {
            const key = runtime.distributionKeys.find((key) => key.token === distToken)
            if (key === undefined) return
            key.usage = {
              inputTokens: (key.usage?.inputTokens ?? 0) + usage.inputTokens,
              outputTokens: (key.usage?.outputTokens ?? 0) + usage.outputTokens,
              requests: (key.usage?.requests ?? 0) + 1,
            }
            usageDirty = true
            setTimeout(flushUsage, 1_000).unref?.()
          },
        })
        log(`OpenAI 兼容端点就绪：${runtime.openaiGateway.baseUrl}（分发 key 在面板生成）`)
      } catch (error) {
        warn(`OpenAI 兼容端点启动失败：${error instanceof Error ? error.message : String(error)}`)
      }
    }

    if (config.endpoint.enabled === true) {
      try {
        const token = resolveEndpointToken(dataDir, process.env)
        runtime.endpoint = await startLocalEndpoint({
          port: resolvePort(config.endpoint.port),
          token,
          planClient: runtime.client,
          models: loadModels,
          log,
        })
        log(`本地端点就绪：${runtime.endpoint.baseUrl}（pi-ai 路线的 baseURL / apiKey）`)
      } catch (error) {
        warn(`本地端点启动失败（pi-ai 回落路线不可用）：${error instanceof Error ? error.message : String(error)}`)
      }
    }
    runtime.ready = true
    log(`账号库：${dbFile}（${runtime.pool.list().length} 个账号）`)
    return runtime
  }

  /**
   * 注册 DSH 的扩展点（**同步**），返回可撤销的 cleanup。
   *
   * 官方标准：`apply` 内每个资源都用 `ctx.effect` / `ctx.on` 注册并交出 cleanup。
   * 这里把「适配器 + 状态工具 + 定期清理」打成**一个** effect，返回的 disposer
   * 会按反序释放它们 —— 这样插件被禁用/热重载时不会留下悬挂的 llm 路由。
   *
   * ⚠ 两条硬约束（都是「插件加载了但模型列表里没有」的直接成因）：
   * 1. `ctx.effect` 缺失时**直接注册**，不能整体放弃；
   * 2. `ctx.llm` 此刻可能还没就绪 → 退到 `ctx.inject(['llm'])` 等它出现；
   *    两者都不可用时把原因写进 `runtime.error`，让状态工具报出来。
   */
  const register = () => {
    /** 已登记的撤销函数（反序执行）。 */
    const undos = []
    const addUndo = (undo) => {
      if (typeof undo === 'function' && undo !== ctx) undos.push(undo)
    }

    const doRegister = () => {
      /** ① llm 适配器路由（统一 + 每账号一栏，workbuddy 模式）。 */
      const adapter = new NativeZcodeStartPlanAdapter({
        client: runtime.client,
        models: loadModels,
        provider: config.provider,
        displayName: config.displayName,
        log,
        /** 每个启用账号一个独立 provider 栏位（config.accountProviders 可关）。 */
        accountProviders: config.accountProviders !== false,
        pool: runtime.pool,
        unifiedVisible: settings.unifiedModelList !== false,
        hiddenAccounts: settings.hiddenModelLists,
      })
      runtime.adapter = adapter
      /**
       * 当前注册的路由集合（统一栏位 + 启用账号的栏位）。账号增删/启停/
       * 统一栏位开关时用 `handle.replace()` 原子换路由 —— 宿主会在
       * commitRoutes 里自动广播 `llm/adapters-updated`，模型选择器随即重拉。
       */
      let registrationHandle
      const currentRoutes = () => {
        /** 统一栏位永远注册（关掉只是空目录隐藏，路由保留让老会话不炸）。 */
        const routes = [config.provider]
        if (config.accountProviders !== false) {
          for (const entry of runtime.pool.list()) {
            if (entry.enabled === true) {
              routes.push(NativeZcodeStartPlanAdapter.accountRoute(config.provider, entry.id))
            }
          }
        }
        return routes
      }
      const syncRoutes = () => {
        try {
          registrationHandle?.replace?.(currentRoutes())
        } catch (error) {
          warn(`切换 llm 路由失败：${error instanceof Error ? error.message : String(error)}`)
        }
      }
      try {
        registrationHandle = ctx.llm.registerAdapter(currentRoutes(), adapter)
        addUndo(registrationHandle)
        runtime.adapterRegistered = true
        runtime.syncAdapterRoutes = syncRoutes
        log(
          `llm 路由已注册：${currentRoutes().length} 条` +
          `（统一：${config.provider}；账号栏位：${config.accountProviders !== false ? '开' : '关'}）`,
        )
      } catch (error) {
        runtime.error = `注册 llm 路由失败：${error instanceof Error ? error.message : String(error)}`
        warn(`${runtime.error}（可能与其他适配器重名）；本插件降级为仅提供状态工具。`)
      }

      /** ② 状态工具。 */
      if (config.statusTool === true && ctx.tools !== undefined) {
        try {
          addUndo(registerStatusTool(ctx, runtime, config, loadModels))
        } catch (error) {
          warn(`状态工具未注册：${error instanceof Error ? error.message : String(error)}`)
        }
      }

      /** ③ 每小时清一次过期的「账号×模型」限流标记（免费额度按自然日结算）。 */
      /**
       * ⚠ 沙箱里**没有** `ctx.setInterval`（宿主禁掉了 Node 定时器），
       * 必须用宿主定时器服务的 `interval`。但它**不能进硬 inject**（#32）：
       * 宿主 0.3 线注册名为 `timer`，0.4.0-rc.1 起改名为 `std:timer`，
       * 硬声明任一名字都会在另一代宿主上把整个 fiber 挂成 pending、
       * 插件完全不激活。故两个名字都走可选注入，谁先出现用谁；
       * 都不出现只丢定期清理与自动领取轮询，模型接入不受影响。
       * `startTimers` 返回撤销函数；重复调用（两名都在）只生效一次。
       */
      let timersStarted = false
      const startTimers = (timer) => {
        if (timersStarted || timer === undefined || typeof timer.interval !== 'function') {
          return () => {}
        }
        timersStarted = true
        const disposers = []
        disposers.push(timer.interval(() => runtime.pool?.sweepExpired(), 60 * 60_000))
        /**
         * 自动领取轮询：**常驻挂载**（开关在 tick 内部判断，关着就空转）。
         * 这样面板拨一下即生效，不需要重启宿主。
         *
         * ⚠ 定时器服务的 `interval` **只在第一个完整周期之后**才触发，不会立即执行。
         * 旧实现只有这一条定时器 ⇒ 宿主启动后要等满一个间隔（默认 6 小时）才有第一轮，
         * 期间 `autoClaim.lastRunAt` 恒为 0，用户看到的就是「自动领取无作用」。
         *
         * 对策：加一条**短周期心跳**（1 分钟）只负责「该跑了吗」的判定 ——
         * 它读 `lastRunAt`，到点（或从未跑过）才真正触发 tick。
         * 不依赖定时器服务的 `setTimeout`（该 API 在宿主服务上不保证存在）。
         */
        const autoClaim = runtime.autoClaim
        if (autoClaim !== undefined) {
          const intervalMs = Math.max(5 * 60_000, config.autoClaim.intervalMs)
          /** 首轮宽限：启动后 30 秒内不跑，等账号池与 captcha 就绪。 */
          const startedAt = Date.now()
          const FIRST_RUN_GRACE_MS = 30_000
          disposers.push(timer.interval(() => {
            if (autoClaim.isEnabled() !== true) return
            const now = Date.now()
            /** 启动宽限期内跳过（心跳会再来）。 */
            if (now - startedAt < FIRST_RUN_GRACE_MS) return
            const last = autoClaim.stats().lastRunAt
            /**
             * 从未跑过（last=0）→ 立即跑；
             * 已跑过 → 距上次满一个间隔才跑。
             * 这样「拨开关后 1 分钟内」必然有一轮，而不是最长等 6 小时。
             */
            const due = last === 0 || now - last >= intervalMs
            if (!due) return
            autoClaim.tick().catch((error) => {
              warn(`自动领取轮次失败：${error instanceof Error ? error.message : String(error)}`)
            })
          }, 60_000))
        }
        return () => {
          timersStarted = false
          for (const dispose of disposers.splice(0).reverse()) {
            try {
              if (typeof dispose === 'function') dispose()
            } catch {
              // 撤销失败不影响其余清理。
            }
          }
        }
      }
      if (typeof ctx.inject === 'function') {
        /**
         * 真宿主：可选注入两个名字。回调 ctx 的 fiber 已声明该服务，
         * 访问 `timerCtx[name]` 合法；effect 托管撤销，服务下线自动停表、
         * 重新上线可再次启动。未出现的那个名字保持 pending（与 webServer
         * 在 headless 下同理），不挂本插件的 fiber。
         */
        for (const timerName of ['std:timer', 'timer']) {
          try {
            ctx.inject([timerName], (timerCtx) => {
              const start = () => startTimers(timerCtx[timerName])
              if (typeof timerCtx.effect === 'function') timerCtx.effect(start)
              else addUndo(start())
            })
          } catch (error) {
            warn(`定时器服务 ${timerName} 可选注入失败（定期清理与自动领取轮询可能不可用）：${error instanceof Error ? error.message : String(error)}`)
          }
        }
      } else {
        /**
         * 单测/假 ctx 没有 `ctx.inject`：直接读属性（真宿主 façade 上
         * 未声明属性会抛错，所以这条路只在无 inject 时走）。
         */
        let directTimer
        try {
          directTimer = ctx['std:timer'] ?? ctx.timer
        } catch {
          directTimer = undefined
        }
        if (directTimer !== undefined && typeof directTimer.interval === 'function') {
          addUndo(startTimers(directTimer))
        } else {
          warn('timer 服务不可用，跳过每小时限流清理与自动领取轮询（限流标记仍会在每次请求时自然过期）')
        }
      }

      /**
       * ④ 账号池管理路由 —— **不在这里注册**。
       *
       * 路由要挂到 `webServer` 上，而 `webServer` 是可选服务：宿主只把
       * `inject` 声明过的服务挂到 facade 上，把 `webServer` 写进硬 inject
       * 又会让 headless profile 整个 fiber 挂起。两种写法都错过一个版本：
       * - 0.4.4：从 facade 探测 `ctx.webServer` → 永远拿不到 → 静默跳过（面板 404）；
       * - 只把 `webServer` 加回 inject → headless 下整插件不加载。
       *
       * 正解在 `index.js` 的 `ctx.inject(['webServer'], …)` 回调里调用
       * `registerManageRoutes(webCtx)`：服务出现才注册、消失则 effect 自动撤销。
       * （`syncRoutes` / `settings` / `log` 都在闭包里，回调直接复用。）
       */
      runtime.syncRoutes = syncRoutes
    }

    /**
     * `inject: ['llm', …]` 已保证 `ctx.llm` 就绪后才 apply，
     * 所以这里直接注册即可；保留一个兜底分支应对宿主延迟挂载的情况。
     * facade 上没有 `ctx.inject`，不能用它做兜底。
     */
    if (ctx.llm !== undefined) {
      doRegister()
    } else {
      runtime.error = 'llm 服务尚未就绪（inject 已声明，但 apply 时仍不可用）。'
      warn(runtime.error)
    }

    /** 返回 cleanup：反序撤销。 */
    return () => {
      for (const undo of undos.splice(0).reverse()) {
        try {
          undo()
        } catch (error) {
          warn(`撤销注册失败：${error instanceof Error ? error.message : String(error)}`)
        }
      }
    }
  }

  /**
   * ④ 账号池管理路由（由 `index.js` 的 `ctx.inject(['webServer'], …)` 调用）。
   *
   * 之所以单独暴露而不是在 `register()` 里顺手连上：`webServer` 是**可选**
   * 服务，必须用 cordis 的可选注入在它出现时才注册。这里拿到的 `webCtx`
   * 保证带 `webServer`，于是不需要任何探测分支 —— 路由条目多一条都会被
   * 立刻打日志，面板 404 这类症状下次能直接从日志定位。
   *
   * @param {any} webCtx 带 `webServer` 的 context（可选注入回调参数）
   * @returns {() => void} 撤销函数（已用 effect 托管时宿主会再调一次也无害）
   */
  const registerManageRoutes = (webCtx) => {
    const undos = []
    const addUndo = (undo) => {
      if (typeof undo === 'function' && undo !== webCtx) undos.push(undo)
    }
    const undoAll = () => {
      for (const undo of undos.splice(0).reverse()) {
        try {
          undo()
        } catch (error) {
          warn(`撤销管理路由失败：${error instanceof Error ? error.message : String(error)}`)
        }
      }
    }
    if (typeof webCtx?.webServer?.register !== 'function') {
      warn('webServer 服务不可用（预期的可选注入未生效）：账号面板路由已跳过')
      return undoAll
    }
    if (runtime.pool === undefined) {
      warn('账号池尚未就绪：账号面板路由已跳过（初始化失败时才会发生）')
      return undoAll
    }
    if (runtime.adapter === undefined) {
      warn('llm 适配器尚未建立：账号面板路由已跳过（初始化失败时才会发生）')
      return undoAll
    }
    const adapter = runtime.adapter
    const routes = makeManageRoutes({
      pool: runtime.pool,
      fetchBalance: (credential) => fetchBalance(credential),
      /**
       * 领取赠送额度要 captcha：复用 plan-client 的**同一份**串行队列与退避闸门，
       * 避免面板点击与推理链路各自起一份 CDP 会话互相踩页面。
       */
      client: runtime.client,
      /**
       * 0.6.6 起**不再替用户重启**（spawn 杀进程 + 计划任务被火绒判毒，且
       * 宿主 Job Object 会连带杀死脚本）。只生成用户可复制的启动命令。
       */
      buildRestartCommand,
      /** OpenAI 网关（0.9.3）：运行时句柄 + settings 开关的读写。 */
      getOpenAiGateway: () => runtime.openaiGateway,
      getOpenAiGatewayEnabled: () => settings.openaiGatewayEnabled === true,
      setOpenAiGatewayEnabled: (enabled) => {
        settings.openaiGatewayEnabled = enabled === true
        saveSettings()
      },
      getOpenAiGatewayLan: () => gatewayLanEnabled(settings, config),
      setOpenAiGatewayLan: (lan) => {
        settings.openaiGatewayLan = lan === true
        saveSettings()
      },
      /** 分发 key CRUD（0.9.4）：内存表为权威，改动即落盘。 */
      listDistributionKeys: () => runtime.distributionKeys.map(publicDistributionKey),
      createDistributionKey: ({ name, quotaTotal, accountId }) => {
        /** accountId 必须真在池里（钉定到不存在的账号 = 请求全 404）。 */
        if (typeof accountId === 'string' && accountId.length > 0) {
          const exists = runtime.pool.list().some((entry) => entry.id === accountId)
          if (!exists) throw new Error(`账号不存在：${accountId}`)
        }
        const raw = createDistributionKey(name, { quotaTotal, accountId })
        runtime.distributionKeys.push(raw)
        saveDistributionKeys(dataDir, runtime.distributionKeys)
        return { token: raw.token, public: publicDistributionKey(raw) }
      },
      updateDistributionKey: (id, patch) => {
        const key = runtime.distributionKeys.find((key) => key.id === id)
        if (key === undefined) return false
        if (typeof patch.enabled === 'boolean') key.enabled = patch.enabled
        if (patch.quotaTotal === null) key.quotaTotal = null
        else if (Number.isFinite(patch.quotaTotal) && patch.quotaTotal > 0) key.quotaTotal = Math.floor(patch.quotaTotal)
        if (typeof patch.name === 'string' && patch.name.trim().length > 0) key.name = patch.name.trim()
        saveDistributionKeys(dataDir, runtime.distributionKeys)
        return true
      },
      deleteDistributionKey: (id) => {
        const before = runtime.distributionKeys.length
        runtime.distributionKeys = runtime.distributionKeys.filter((key) => key.id !== id)
        if (runtime.distributionKeys.length === before) return false
        saveDistributionKeys(dataDir, runtime.distributionKeys)
        return true
      },
      /**
       * captcha 载体状态：**每次 /summary 都现探一次**（一次本机 HTTP GET，几毫秒）。
       * 不做缓存 —— 用户点「以调试模式重启」后回来刷新，必须立刻看到新状态。
       * 探测本身失败不影响 summary 其余字段。
       */
      probeCaptcha: async () => {
        const minter = runtime.minter
        const fallback = { mode: config.captcha.mode, debugPort: config.captcha.debugPort, reachable: false }
        if (minter === undefined || typeof minter.probe !== 'function') return fallback
        try {
          const outcome = await minter.probe()
          return {
            ...fallback,
            reachable: outcome?.ok === true,
            ...(outcome?.ok === true ? {} : { reason: outcome?.reason }),
          }
        } catch (error) {
          return { ...fallback, reason: error instanceof Error ? error.message : String(error) }
        }
      },
      log,
      settings,
      mediaChoices,
      setMediaMode(mode) {
        const previous = settings.mediaMode
        settings.mediaMode = mode
        if (!saveSettings()) {
          settings.mediaMode = previous
          return false
        }
        if (mode !== previous) mediaChoices.clear()
        return true
      },
      onChanged: () => runtime.syncAdapterRoutes?.(),
      onSetUnifiedVisible: (visible) => {
        adapter.setUnifiedVisible(visible)
        settings.unifiedModelList = visible === true
        saveSettings()
        runtime.syncAdapterRoutes?.()
        log(`统一选号栏位${visible === true ? '已显示' : '已隐藏'}`)
      },
      onSetAccountVisible: (accountId, visible) => {
        adapter.setAccountVisible(accountId, visible)
        const hidden = new Set(settings.hiddenModelLists)
        if (visible === true) hidden.delete(accountId)
        else hidden.add(accountId)
        settings.hiddenModelLists = [...hidden]
        saveSettings()
        runtime.syncAdapterRoutes?.()
        const nickname = runtime.pool?.get(accountId)?.nickname ?? accountId.slice(0, 8)
        log(`账号「${nickname}」的模型栏位${visible === true ? '已显示' : '已隐藏'}`)
      },
      /** 自动领取开关：拨盘位置写 settings.json（重启后保持），控制器即时生效。 */
      getAutoClaimEnabled: () => runtime.autoClaim?.isEnabled() === true,
      getAutoClaimStats: () => runtime.autoClaim?.stats?.() ?? {},
      onSetAutoClaim: (enabled) => {
        const applied = runtime.autoClaim?.setEnabled(enabled) === true
        settings.autoClaim = enabled === true
        saveSettings()
        log(`自动领取${applied ? '已开启（新活动会被自动领取）' : '已关闭（探测仍可用，领取需手动点）'}`)
        return applied
      },
      /** 拨开开关后立即跑一轮：不让用户等满一个轮询间隔（默认 6 小时）。 */
      runAutoClaim: () => runtime.autoClaim?.tick?.() ?? Promise.resolve([]),
    })
    for (const route of routes) addUndo(webCtx.webServer.register(route))
    log(`管理路由已注册：${routes.length} 条（/api/zcode-start-plan/*）`)
    return undoAll
  }

  return { runtime, init, register, registerManageRoutes, dispose, loadModels, dataDir }
}

/**
 * 状态工具（模型可见）：账号数 / 模型 / captcha 观测 / 本地端点。
 *
 * 刻意**不**返回凭据、token 或任何可用于登录的秘密 —— 只给可诊断的元数据。
 */
export function registerStatusTool(ctx, runtime, config, loadModels) {
  const tool = {
    name: 'zcode_start_plan_status',
    description:
      'Return the ZCode free-plan channel status for this DSH profile: registered provider route, models, ' +
      'account pool size (no credentials), per-account rate-limit markers, and captcha availability. ' +
      'Use when a model call on the zcode-start-plan provider fails with QUOTA / AUTH / RATE_LIMIT.',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    output: {
      schema: { type: 'object', additionalProperties: true },
      /**
       * ⚠ 输出必须是**无损 JSON**：宿主会校验 `JSON.parse(text)` 再与原值深比较，
       * 带缩进的 `JSON.stringify(value, null, 2)` 会被判 `value is not lossless JSON`
       * 而拒绝整个工具结果。故用紧凑序列化。
       */
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
    },
    async execute() {
      /**
       * ⚠ 返回值里**不能有 `undefined`**：`JSON.stringify` 会直接丢掉这些键，
       * 宿主拿 `JSON.parse(text)` 与原值深比较时会判定「不是无损 JSON」而拒绝整个结果。
       * 故缺省值一律用 `null`。
       */
      const accounts = (runtime.pool?.list() ?? []).map((entry, index) => ({
        index: index + 1,
        id: entry.id,
        nickname: entry.nickname,
        enabled: entry.enabled,
        userIdTail: typeof entry.user_id === 'string' ? entry.user_id.slice(-6) : null,
        limitedModels: Object.keys(entry.model_rate_limits ?? {}),
        lastError: entry.last_error ?? null,
      }))
      const captionProbe =
        runtime.minter === undefined ? { ok: false, reason: 'captcha 产出器未初始化' } : await runtime.minter.probe()
      /**
       * 三路模型视图（1.0.8）：模型没出现在选择器里时，对着上游原始数据看
       * 哪一路缺了 —— 目录（client/configs）、权益（billing/balances）、
       * 迁移提示（draftModelMigration）、生效（合并 + config.models 过滤后，
       * 即宿主真正拿到的列表）。
       */
      let modelViews = { remote: [], entitled: [], hinted: [], effective: null, entitledOk: null }
      try {
        const first = runtime.pool?.list({ withCredentials: true })[0]
        if (first?.credential !== undefined) {
          const catalog = await resolveModelCatalog(first.credential, {
            whitelist: config.models === 'auto' ? 'auto' : config.models,
          })
          modelViews = catalog
        }
      } catch (error) {
        warn(`状态工具拉取模型目录失败：${error instanceof Error ? error.message : String(error)}`)
      }
      return {
        provider: config.provider,
        displayName: config.displayName,
        models: modelViews.effective !== null ? modelViews.effective.map((model) => model.id) : [],
        /** 上游 `client/configs → builtinModels` 原始目录 id（不含权益-only 模型）。 */
        upstreamCatalog: {
          source: 'client/configs builtinModels',
          ids: modelViews.remote.map((model) => model.id),
        },
        /** 上游 `billing/balances → show_name` 权益模型（可用性的真话，含余量）。 */
        entitledModels: {
          source: 'billing/balances show_name',
          entries: modelViews.entitled.map((item) => ({
            id: item.id,
            availableUnits: item.availableUnits ?? null,
            totalUnits: item.totalUnits ?? null,
          })),
        },
        /**
         * 官方「最新旗舰已上线」的迁移目标（`configs → draftModelMigration`）。
         * 这一路只有 id —— 用来解释「权益接口挂了但模型还在」或反过来。
         */
        migrationHintModels: {
          source: 'client/configs draftModelMigration.targetModelId',
          ids: modelViews.hinted,
        },
        /** config.models 当前取值（'auto' = 跟随上游；数组 = 白名单）。 */
        modelsConfig: config.models === 'auto' ? 'auto' : [...(Array.isArray(config.models) ? config.models : [])],
        /**
         * 权益那一路到底取到没有（1.0.9）。`false` = billing 不可达 ——
         * 「目录缺权益-only 模型」多半就是它，而不是真的没有额度。
         * 缺省用 `null`（不是 undefined）：宿主会对结果做无损 JSON 校验。
         */
        modelsEntitledOk: modelViews.entitledOk === true ? true : modelViews.entitledOk === false ? false : null,
        accountCount: accounts.length,
        enabledAccountCount: accounts.filter((entry) => entry.enabled).length,
        accounts,
        captcha: {
          mode: config.captcha.mode,
          debugPort: config.captcha.debugPort,
          reachable: captionProbe.ok,
          reason: captionProbe.reason ?? null,
          ...(runtime.client?.observability?.() ?? {}),
        },
        /** 自动领取观测（未开启时 enabled:false）。 */
        autoClaim: {
          enabled: runtime.autoClaim !== undefined,
          ...(runtime.autoClaim?.stats?.() ?? {}),
        },
        endpoint: runtime.endpoint === undefined ? null : { baseUrl: runtime.endpoint.baseUrl, port: runtime.endpoint.port },
        /** 诊断字段：模型没出现在选择器里时，先看这两个。 */
        adapterRegistered: runtime.adapterRegistered === true,
        error: runtime.error ?? null,
      }
    },
  }
  /**
   * 返回 disposer（官方标准：注册即交出 cleanup）。
   * 有 `ctx.effect` 时由它托管；没有时把 `register()` 的撤销函数原样交出去。
   */
  if (typeof ctx.effect === 'function') {
    return ctx.effect(() => ctx.tools.register(tool))
  }
  return ctx.tools.register(tool)
}
