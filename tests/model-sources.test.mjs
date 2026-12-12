/**
 * 生效模型目录的**三路来源**（1.0.8）。
 *
 * 上游把「有哪些模型」拆成三个不同步的地方：
 *
 * | 来源 | 端点 / 字段 | 只有它知道什么 |
 * |---|---|---|
 * | 目录 | `client/configs → builtinModels` | 完整元数据（ctx / max / vision / 档位） |
 * | 权益 | `billing/balances → show_name` | 这个账号**真能用**哪些 + 余量 |
 * | 迁移提示 | `configs → draftModelMigration.targetModelId` | 官方「最新旗舰已上线」 |
 *
 * GLM-5.4 在目录里**没有**（2026-12-05 实测，换 app_version 3.19.0→5.0.0 不变），
 * 只在权益与迁移提示里。此前只靠权益 —— 权益接口挂掉（429 / 空壳）或该账号
 * 还没领到那份额度时，新模型就整个从选择器消失，而它其实能对话。
 */

import test from 'node:test'
import assert from 'node:assert/strict'

import { fetchMigrationHintModels, resolveModelCatalog } from '../lib/upstream-api.js'
import { planCatalogCache } from '../lib/model-catalog.js'

const CREDENTIAL = { zcode_jwt: 'jwt-probe', device_mid: 'dev-probe', app_version: '4.1.2' }

const CONFIGS_PREFIX = 'https://zcode.z.ai/api/v1/client/configs'
const BALANCE_PREFIX = 'https://zcode.z.ai/api/v1/zcode-plan/billing/balance'

function jsonResponse(body) {
  return {
    ok: true,
    status: 200,
    async json() {
      return body
    },
    async text() {
      return JSON.stringify(body)
    },
  }
}

/** 按 URL 前缀分流的 mock fetch（configs / balance 各回各的）。 */
function routedFetch({ configs, balance }) {
  const calls = []
  const fetchImpl = async (url) => {
    const href = String(url)
    calls.push(href)
    if (href.startsWith(CONFIGS_PREFIX)) {
      if (configs instanceof Error) throw configs
      if (configs === undefined) return { ok: false, status: 429, async json() { return {} }, async text() { return '' } }
      return jsonResponse(configs)
    }
    if (href.startsWith(BALANCE_PREFIX)) {
      if (balance instanceof Error) throw balance
      if (balance === undefined) return { ok: false, status: 429, async json() { return {} }, async text() { return '' } }
      return jsonResponse(balance)
    }
    throw new Error(`未预期的请求：${href}`)
  }
  return { calls, fetchImpl }
}

/** 上游 `client/configs` 的真实形状（只保留本测试用到的字段）。 */
function configsBody({ models, migrationTarget } = {}) {
  return {
    code: 0,
    data: {
      builtinModels: models === undefined
        ? {
          0: { modelId: 'GLM-5.3', name: 'GLM-5.3', contextWindow: 1_000_000, maxCompletionTokens: 128_000, capabilities: {}, reasoning: { levels: { low: {}, high: {}, max: {} }, defaultLevel: 'max' } },
          1: { modelId: 'GLM-5.3-Flash', name: 'GLM-5.3-Flash', contextWindow: 1_000_000, maxCompletionTokens: 128_000, capabilities: { vision: true }, reasoning: { levels: { low: {}, high: {}, max: {} }, defaultLevel: 'max' } },
        }
        : models,
      configs: migrationTarget === undefined
        ? {}
        : {
          draftModelMigration: {
            notice: { 'zh-CN': '最新旗舰 GLM 模型已上线！' },
            revision: 2,
            sourceModelIds: ['GLM-5.3-Flash', 'GLM-5.3'],
            targetModelId: migrationTarget,
          },
        },
    },
  }
}

function balanceBody(showNames) {
  return {
    code: 0,
    data: {
      server_time: 1_796_000_000,
      plans: [],
      balances: showNames.map((showName, index) => ({
        plan_id: `p${index}`,
        show_name: showName,
        unit_type: 'token',
        total_units: 100_000_000,
        available_units: 100_000_000,
      })),
    },
  }
}

test('fetchMigrationHintModels: 只取 targetModelId，不把 sourceModelIds 当可用模型', () => {
  /**
   * ⚠ `sourceModelIds` 是**被迁移走的旧模型**。把它也当可用模型，等于凭空
   * 多出已经下线的 id（而且它们本来就在目录里，多出来只会污染白名单交集）。
   */
  const { fetchImpl } = routedFetch({ configs: configsBody({ migrationTarget: 'GLM-5.4' }), balance: balanceBody([]) })
  return fetchMigrationHintModels(CREDENTIAL, fetchImpl).then((ids) => {
    assert.deepEqual(ids, ['GLM-5.4'])
  })
})

test('fetchMigrationHintModels: 缺字段 / 脏值 / 拉取失败都返回空数组（不抛）', async () => {
  const cases = [
    ['没有 draftModelMigration', configsBody()],
    ['targetModelId 是空串', configsBody({ migrationTarget: '   ' })],
    ['targetModelId 不是字符串', configsBody({ migrationTarget: 42 })],
  ]
  for (const [label, configs] of cases) {
    const { fetchImpl } = routedFetch({ configs, balance: balanceBody([]) })
    assert.deepEqual(await fetchMigrationHintModels(CREDENTIAL, fetchImpl), [], label)
  }
  /** 拉取失败（429 / 抛错）同样只是空数组 —— 目录诊断不该被它拖挂。 */
  for (const broken of [undefined, new Error('boom')]) {
    const { fetchImpl } = routedFetch({ configs: broken, balance: balanceBody([]) })
    assert.deepEqual(await fetchMigrationHintModels(CREDENTIAL, fetchImpl), [])
  }
})

test('resolveModelCatalog: 权益接口挂掉时，迁移提示仍让 GLM-5.4 留在生效目录', async () => {
  /**
   * 这是本组修复的**核心场景**：上游 `billing/balances` 429（余额接口被限流是常态，
   * `fetchBalance` 有 3 次重试也仍可能全失败）。仅仅因为余额查不到就不给用户
   * 已经能对话的模型，是「权益明明有、聊天却总是空」的孪生问题。
   *
   * ⚠ 这里用**抛错**而不是 429 来模拟失败：`fetchBalance` 对 429 会按 1.5s/3s
   * 退避重试三次，那让单测白等近 5 秒；抛错路径立即返回空数组，语义相同。
   */
  const { fetchImpl } = routedFetch({ configs: configsBody({ migrationTarget: 'GLM-5.4' }), balance: new Error('balance 接口不可达') })
  const catalog = await resolveModelCatalog(CREDENTIAL, { whitelist: 'auto', fetchImpl })

  assert.deepEqual(catalog.remote.map((model) => model.id), ['GLM-5.3', 'GLM-5.3-Flash'])
  /**
   * ⚠ `entitled` 仍是空数组（调用方不必到处判 undefined），但 `entitledOk`
   * 必须为 `false` —— 这是「失败」与「成功但没桶」的唯一区别（1.0.9）。
   */
  assert.deepEqual(catalog.entitled, [], '权益拉取失败 = 空数组，不是抛错')
  assert.equal(catalog.entitledOk, false, '但要能分辨出「没取到」')
  assert.deepEqual(catalog.hinted, ['GLM-5.4'])
  assert.deepEqual(catalog.effective.map((model) => model.id), ['GLM-5.3', 'GLM-5.3-Flash', 'GLM-5.4'])

  /** 兜底表补上的元数据必须能让宿主正常建模型（视觉 + 七档 + 分模型版本下限）。 */
  const glm54 = catalog.effective.find((model) => model.id === 'GLM-5.4')
  assert.equal(glm54.supportsImage, true)
  assert.equal(glm54.minAppVersion, '4.2.0')
  assert.equal(glm54.contextWindow, 1_000_000)
  assert.equal(glm54.maxTokens, 128_000)
})

test('resolveModelCatalog: 三路同时有 GLM-5.4 时合并成一行，保留权益余量', async () => {
  /**
   * 目录收录了它（未来会发生的）+ 权益 + 提示 → 一行，且目录元数据优先。
   * ⚠ 这里目录只有 5.3 与 5.4 两个（不含 5.3-Flash），用来分辨「谁提供了哪一行」。
   */
  const configs = configsBody({
    migrationTarget: 'GLM-5.4',
    models: [
      { modelId: 'GLM-5.3', name: 'GLM-5.3', contextWindow: 1_000_000, maxCompletionTokens: 128_000 },
      { modelId: 'GLM-5.4', name: 'GLM-5.4', contextWindow: 2_000_000, maxCompletionTokens: 131_072, capabilities: { vision: true }, reasoning: { levels: { low: {}, max: {} }, defaultLevel: 'max' } },
    ],
  })
  const { fetchImpl } = routedFetch({ configs, balance: balanceBody(['GLM-5.4']) })
  const catalog = await resolveModelCatalog(CREDENTIAL, { whitelist: 'auto', fetchImpl })

  assert.deepEqual(catalog.effective.map((model) => model.id), ['GLM-5.3', 'GLM-5.4'], '不得重复')
  const glm54 = catalog.effective.find((model) => model.id === 'GLM-5.4')
  assert.equal(glm54.contextWindow, 2_000_000, '目录收录后以目录为准，压过兜底表')
  assert.equal(glm54.maxTokens, 131_072)
  assert.equal(glm54.entitledUnits, 100_000_000, '权益余量仍要带上')
  void fetchImpl
})

test('resolveModelCatalog: configs 挂掉时目录与提示都空，只剩权益那一路', async () => {
  /** 目录端点挂了不该把权益的可用性真相一起作废。 */
  const { fetchImpl } = routedFetch({ configs: undefined, balance: balanceBody(['GLM-5.4']) })
  const catalog = await resolveModelCatalog(CREDENTIAL, { whitelist: 'auto', fetchImpl })

  assert.deepEqual(catalog.remote, [])
  assert.deepEqual(catalog.hinted, [])
  assert.deepEqual(catalog.entitled.map((item) => item.id), ['GLM-5.4'])
  assert.deepEqual(catalog.effective.map((model) => model.id), ['GLM-5.4'])
})

test('resolveModelCatalog: 余额接口只试一次，不为目录白等 3 轮退避', async () => {
  /**
   * 面板/CLI 的 `fetchBalance` 要 3 轮（间隔 1.5s + 3s）才敢说「余额不可用」——
   * 那是余额卡片的语义。模型目录只想知道有哪些 id，余额抖一下就让用户多等
   * 4.5 秒（甚至超过宿主 listModels 预算）是纯浪费。
   *
   * ⚠ 这条测试就是防止有人「统一重试策略」时把 3 轮带回目录路径：
   * 命中 429 时目录必须在 ~0ms 内返回，而不是 4.5 秒后。
   */
  const { calls, fetchImpl } = routedFetch({ configs: configsBody({ migrationTarget: 'GLM-5.4' }), balance: undefined })
  const started = Date.now()
  const catalog = await resolveModelCatalog(CREDENTIAL, { whitelist: 'auto', fetchImpl })
  const elapsed = Date.now() - started

  const balanceCalls = calls.filter((href) => href.startsWith(BALANCE_PREFIX))
  assert.equal(balanceCalls.length, 1, `余额只该请求 1 次，实际 ${balanceCalls.length} 次`)
  assert.ok(elapsed < 1_500, `目录解析不该进入退避等待（实测 ${elapsed}ms）`)
  assert.deepEqual(catalog.entitled, [])
  /** 余額拿不到时，迁移提示仍把 GLM-5.4 补回来 —— 这正是本版要保的行为。 */
  assert.deepEqual(catalog.effective.map((model) => model.id), ['GLM-5.3', 'GLM-5.3-Flash', 'GLM-5.4'])
})

test('resolveModelCatalog: 显式白名单对三路一起生效（交集，空则回退全量）', async () => {
  const { fetchImpl } = routedFetch({ configs: configsBody({ migrationTarget: 'GLM-5.4' }), balance: balanceBody([]) })
  const filtered = await resolveModelCatalog(CREDENTIAL, { whitelist: ['GLM-5.4'], fetchImpl })
  assert.deepEqual(filtered.effective.map((model) => model.id), ['GLM-5.4'], '用户显式只要 5.4 时不该被目录带出 5.3')

  const { fetchImpl: fetch2 } = routedFetch({ configs: configsBody({ migrationTarget: 'GLM-5.4' }), balance: balanceBody([]) })
  const empty = await resolveModelCatalog(CREDENTIAL, { whitelist: ['不存在的模型'], fetchImpl: fetch2 })
  assert.equal(empty.effective.length, 3, '交集为空回退全量（与 1.0.6 语义一致）')
  void fetch2
})

/**
 * ── 1.0.9：权益「没取到」不能变成一份被缓存的缩水目录 ──
 *
 * 这组测试守的是**缓存策略**，不是合并逻辑。1.0.7/1.0.8 的 bug 完全在
 * `assemble` 的缓存判定里，所以当时加的单测（只测 `resolveModelCatalog`）
 * 全绿却挡不住问题。故把判定抽成 `planCatalogCache` 后**直接对它断言**。
 */

test('planCatalogCache: 冷启动权益失败 → 兜底表补回权益-only 模型，并标记降级', () => {
  /**
   * 冷启动是最常见的触发场景，也正是 1.0.8 那个「比缓存少了几个 id」判据漏掉的：
   * 缓存为空时没有 id 可比，缩水目录被当完整结果缓存满 10 分钟。
   */
  const shrunk = [{ id: 'GLM-5.3' }, { id: 'GLM-5.3-Flash' }]
  const fallback = [{ id: 'GLM-5.4' }]
  const plan = planCatalogCache({ effective: shrunk, entitledOk: false, fallback, cache: { value: undefined } })

  assert.deepEqual(plan.value.map((m) => m.id), ['GLM-5.3', 'GLM-5.3-Flash', 'GLM-5.4'], '权益-only 模型不能消失')
  assert.equal(plan.degraded, true, '必须标记降级，让 TTL 缩短以便自愈')
  assert.equal(plan.notify, false)
})

test('planCatalogCache: 已有完整目录时权益失败 → 保留旧值，不让缩水结果覆盖', () => {
  const complete = [{ id: 'GLM-5.3' }, { id: 'GLM-5.4' }]
  const shrunk = [{ id: 'GLM-5.3' }]
  const plan = planCatalogCache({ effective: shrunk, entitledOk: false, cache: { value: complete, degraded: false } })

  assert.deepEqual(plan.value.map((m) => m.id), ['GLM-5.3', 'GLM-5.4'], '完整缓存不得被缩水结果覆盖')
  assert.equal(plan.degraded, false)
})

test('planCatalogCache: 权益成功 → 采纳完整结果，id 集合变化时才通知宿主', () => {
  const before = [{ id: 'GLM-5.3' }, { id: 'GLM-5.4' }]
  const after = [{ id: 'GLM-5.3' }, { id: 'GLM-5.4' }, { id: 'GLM-5.4-Turbo' }]

  const grown = planCatalogCache({ effective: after, entitledOk: true, cache: { value: before, degraded: false } })
  assert.equal(grown.degraded, false)
  assert.equal(grown.notify, true, '新增模型要通知宿重重拉')

  const same = planCatalogCache({ effective: before, entitledOk: true, cache: { value: before, degraded: false } })
  assert.equal(same.notify, false, '集合没变不该触发 commitRoutes')

  /** 首轮（无旧值）不广播：宿主此时本来就在首次拉取。 */
  const first = planCatalogCache({ effective: after, entitledOk: true, cache: { value: undefined } })
  assert.equal(first.notify, false)
})

test('planCatalogCache: 从降级恢复且集合变化 → 通知宿主并清除降级标记', () => {
  /**
   * 降级期间靠兜底表补进来的权益-only 模型，恢复后若**真的不在权益里**就该消失
   * （权益是真相），但 UI 必须被叫回来重拉，否则它一直显示降级那份过期目录。
   */
  const degradedValue = [{ id: 'GLM-5.3' }, { id: 'GLM-5.4' }]
  const nowComplete = [{ id: 'GLM-5.3' }]
  const plan = planCatalogCache({ effective: nowComplete, entitledOk: true, cache: { value: degradedValue, degraded: true } })

  assert.equal(plan.degraded, false, '降级标记必须清掉，否则 TTL 永远短')
  assert.equal(plan.notify, true, '集合从降级值变了，必须让 UI 重拉')
  assert.deepEqual(plan.value.map((m) => m.id), ['GLM-5.3'], '权益是真相：确实没有就移除')
})

test('planCatalogCache: 从降级恢复且集合相同 → 不广播（避免无意义的 commitRoutes）', () => {
  const same = [{ id: 'GLM-5.3' }, { id: 'GLM-5.4' }]
  const plan = planCatalogCache({ effective: same, entitledOk: true, cache: { value: same, degraded: true } })
  assert.equal(plan.degraded, false)
  assert.equal(plan.notify, false)
})
