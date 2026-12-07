/**
 * 模型 id 的**准入校验**（网关与 CLI 共用的唯一判据）。
 *
 * ## 为什么必须有
 *
 * `plan-client.call` 按 `options.model` 选号并直发上游。上游对一个**不存在**的模型
 * 会返回 HTTP 200 + 零内容帧 —— 而 `plan-client` 对「200 但零内容」的处置是把该
 * 账号×模型标记限流到**当日结束**（`markModelRateLimited`）。于是：
 *
 * ```
 * POST /v1/chat/completions {"model": "随便写的"}
 *   → 全部启用账号被标记限流到当日 → 整个池子当天不可用
 * ```
 *
 * 一个拼错的模型名、或一次坏客户端重放，就能做掉整个池子。故模型 id 必须**先**在
 * 入口按目录校验，绝不把未识别的 id 送进选号链路。
 *
 * ## 允许的形态
 *
 * - 目录内 id（大小写不敏感 —— 上游目录是唯一的真相）；
 * - 钉定后缀形态 `<base>@acct:<accountId>` 中的 `<base>`（0.3.0 兼容）；
 * - 目录为空时**放行**（上游不可达且无兜底表：宁可让请求按原样继续，也不能因为
 *   「拿不到目录」把全部请求拒掉）。
 */

/** 把模型 id 归一成「要拿去比对的基础 id」（剥离 `@acct:` 钉定后缀）。 */
export function baseModelId(model) {
  if (typeof model !== 'string') return ''
  const at = model.indexOf('@acct:')
  return (at === -1 ? model : model.slice(0, at)).trim()
}

/**
 * 合并多路模型来源为**生效目录**（1.0.7 起；1.0.8 多了 `hinted` 一路）。
 *
 * ## 为什么不能只看 `client/configs` 的 `builtinModels`
 *
 * 上游的目录端点与权益端点**不同步**：新模型（GLM-5.4，2026-12-05）先在
 * `billing/balances` 权益桶里出现（`show_name`），`builtinModels` 里却没有它。
 * 只按目录建列表的话，用户拿到 1 亿 GLM-5.4 额度却在模型选择器里看不到它。
 * 所以生效目录 = **目录 ∪ 权益 ∪ 迁移提示**，目录外 / 权益-only 的 id
 * 用兜底表补元数据。
 *
 * ## 三路的权威性不同（合并顺序就是权威序）
 *
 * | 来源 | 含义 | 失败时的后果 |
 * |---|---|---|
 * | `remote`（builtinModels） | 「客户端认识哪些模型」，**元数据最全** | 用兜底表补 |
 * | `entitled`（balances） | 「这个账号**真能用**哪些模型」 | 新模型可能整个消失 |
 * | `hinted`（draftModelMigration） | 官方「最新旗舰已上线」的迁移目标 | 同上 |
 *
 * 所以 `hinted` 存在的主要价值是**权益接口挂掉 / 该账号还没领到额度**时仍能
 * 把新模型摆出来（GLM-5.4 在 `builtinModels` 里没有，此前只有权益一条路）。
 * 顺序上 `remote` 先、`hinted` 最后：目录收录后其完整元数据自动压过兜底值，
 * 而 `hinted` 只是 id，永远不会覆盖前面两路的元数据。
 *
 * @param {{
 *   remote?: Array<{ id: string, [k: string]: any }> | undefined,
 *   entitled?: Array<{ id: string, availableUnits?: number, totalUnits?: number }> | undefined,
 *   hinted?: string[] | undefined,
 *   whitelist?: string[] | 'auto' | undefined,
 *   fallback?: Array<{ id: string, [k: string]: any }>,
 * }} sources
 *   - `remote`：`client/configs → builtinModels` 解析结果（目录，元数据最全）
 *   - `entitled`：`billing/balances → show_name` 权益模型（可用性的真话）
 *   - `hinted`：`client/configs → draftModelMigration.targetModelId`（只有 id）
 *   - `whitelist`：`config.models`；`'auto'`（默认）/ undefined = 不过滤
 *   - `fallback`：兜底表（给目录外 / 权益-only id 补元数据）
 * @returns {Array<{ id: string, [k: string]: any }>} 生效目录（去重、大小写归一）
 */
export function mergeModelSources({ remote, entitled, hinted, whitelist, fallback = [] } = {}) {
  /** 权益-only / 目录缺席的 id 用兜底表补元数据；表里也没有就给保守默认。 */
  const metaFor = (id) =>
    fallback.find((entry) => typeof entry?.id === 'string' && entry.id.toLowerCase() === id.toLowerCase()) ??
    { id, name: id, contextWindow: 1_000_000, maxTokens: 128_000, supportsImage: false }

  const merged = []
  const seen = new Set()
  const push = (entry) => {
    if (entry === null || typeof entry !== 'object' || typeof entry.id !== 'string' || entry.id.length === 0) return
    const key = entry.id.toLowerCase()
    if (seen.has(key)) return
    seen.add(key)
    merged.push(entry)
  }
  for (const entry of Array.isArray(remote) ? remote : []) push(entry)
  for (const item of Array.isArray(entitled) ? entitled : []) {
    if (item === null || typeof item !== 'object' || typeof item.id !== 'string' || item.id.length === 0) continue
    const key = item.id.toLowerCase()
    /** ⚠ 合并结果进状态工具（无损 JSON）：undefined 属性会被 JSON.stringify 丢掉，
     * 与原值深比较时判「不是无损」——所以缺值就**不设键**，不能设成 undefined。 */
    const entitledMeta = item.availableUnits !== undefined ? { entitledUnits: item.availableUnits } : {}
    if (seen.has(key)) {
      /** 目录已有该 id：只把权益的可用量带上（不动目录元数据）。 */
      const existing = merged.find((entry) => entry.id.toLowerCase() === key)
      if (item.availableUnits !== undefined) existing.entitledUnits = item.availableUnits
      continue
    }
    push({ ...metaFor(item.id), ...entitledMeta })
  }
  /**
   * 迁移提示只有 id，没有余量信息：只补**尚未出现过**的 id。
   * 排在这里让「目录元数据 > 权益余量」的权威序保持不变，且不产生 `hinted: true`
   * 之类的标记（宿主不认，状态工具的无损 JSON 校验也不需要多一个键）。
   */
  for (const raw of Array.isArray(hinted) ? hinted : []) {
    const id = typeof raw === 'string' ? raw.trim() : ''
    if (id.length === 0) continue
    if (seen.has(id.toLowerCase())) continue
    push({ ...metaFor(id) })
  }

  /**
   * 白名单只在**显式数组**时生效；`'auto'` / 未设置 = 跟随上游（目录 ∪ 权益）。
   * 交集为空时回退全量 —— 与历史语义一致（白名单和目录错位时不该把模型清零）。
   */
  if (Array.isArray(whitelist) && whitelist.length > 0) {
    const allowed = new Set(whitelist.map((id) => String(id).toLowerCase()))
    const filtered = merged.filter((entry) => allowed.has(entry.id.toLowerCase()))
    return filtered.length > 0 ? filtered : merged
  }
  return merged
}

/**
 * 校验模型 id。
 *
 * @param {string} model 客户端请求的模型 id
 * @param {Array<{ id?: string }>} catalog 当前可用模型目录
 * @returns {{ ok: true, id: string } | { ok: false, reason: string, available: string[] }}
 */
export function checkModelId(model, catalog) {
  const ids = (Array.isArray(catalog) ? catalog : [])
    .map((entry) => (typeof entry?.id === 'string' ? entry.id : undefined))
    .filter((id) => typeof id === 'string' && id.length > 0)
  const wanted = baseModelId(model)
  if (wanted.length === 0) {
    return { ok: false, reason: '缺少 model 字段（发请求必须指名模型）', available: ids }
  }
  if (ids.length === 0) return { ok: true, id: wanted }
  const lower = wanted.toLowerCase()
  const hit = ids.find((id) => id.toLowerCase() === lower)
  if (hit !== undefined) return { ok: true, id: hit }
  return {
    ok: false,
    reason: `未知模型「${wanted}」：为避免把全部账号误标限流到当日，只接受目录内的模型`,
    available: ids,
  }
}

/**
 * 决定**这一次**的目录结果该怎么进缓存（1.0.9）。
 *
 * 这是模型「从选择器里掉出去且不恢复」那个 bug 的唯一判据，抽成纯函数以便直接测。
 *
 * ## 为什么判据是「权益取到没有」，而不是「比缓存少了几个 id」
 *
 * 后者（1.0.8 的做法）在**冷启动时恒不成立**：缓存是空的，没有 id 可比，于是缩水
 * 目录被当成完整结果缓存满 TTL —— 正好漏掉最常见的触发场景（宿主刚启动、billing
 * 抖一下）。而 `entitledOk === false` 直接说明「这份目录缺了权益那一路」，与缓存里
 * 有什么无关。
 *
 * ## 三种结局
 *
 * | 权益 | 已有完整缓存 | 结局 |
 * |---|---|---|
 * | 取到 | — | 覆盖缓存，`notify` = id 集合是否变化 |
 * | 没取到 | 有 | **保留旧值**（旧但完整），只刷新时间戳节流重试 |
 * | 没取到 | 无 | 用兜底表补齐后进缓存，标记 `degraded`（短 TTL 自愈） |
 *
 * @param {{
 *   effective: Array<{ id: string, [k: string]: any }>,
 *   entitledOk: boolean,
 *   fallback?: Array<{ id: string, [k: string]: any }>,
 *   cache?: { value?: Array<{ id: string, [k: string]: any }>, degraded?: boolean },
 * }} input
 * @returns {{ value: Array<any>, degraded: boolean, notify: boolean }}
 */
export function planCatalogCache({ effective, entitledOk, fallback = [], cache = {} }) {
  const previous = Array.isArray(cache.value) ? cache.value : undefined
  const wasDegraded = cache.degraded === true

  if (entitledOk === true) {
    /**
     * 完整结果。id 集合变化就通知宿主重拉。
     *
     * ⚠ **不要加 `!wasDegraded` 条件**：从降级恢复时集合也可能变（降级期间靠兜底表
     * 补进来的权益-only 模型，恢复后若真的不在权益里就该消失），UI 必须被叫回来
     * 重拉，否则它会一直显示降级那份过期目录。
     */
    const notify =
      previous !== undefined &&
      (previous.length !== effective.length ||
        previous.some((model) => !effective.some((next) => next.id.toLowerCase() === model.id.toLowerCase())))
    return { value: effective, degraded: false, notify }
  }

  /** 权益没取到，但手里已有完整目录：**绝不覆盖**，刷新时间戳即顺手节流重试。 */
  if (previous !== undefined && !wasDegraded) {
    return { value: previous, degraded: false, notify: false }
  }

  /** 冷启动 / 上一份也是降级的：用兜底表把权益-only 模型补回来，短 TTL 等自愈。 */
  const seen = new Set(effective.map((model) => model.id.toLowerCase()))
  const extra = fallback.filter((model) => !seen.has(model.id.toLowerCase()))
  return {
    value: extra.length === 0 ? effective : [...effective, ...extra.map((model) => ({ ...model }))],
    degraded: true,
    notify: false,
  }
}
