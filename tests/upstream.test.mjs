import test from 'node:test'
test('设备会话在运行期稳定且设备之间隔离', () => {
  const session = (device_mid) => buildZcodeHeaders({ device_mid })['X-Session-Id']
  const first = session('device-a')
  assert.match(first, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/)
  for (let index = 0; index < 1000; index++) session('device-' + index)
  assert.equal(session('device-a'), first)
  assert.notEqual(session('device-b'), first)
  assert.notEqual(buildZcodeHeaders({ device_mid: 'device-a' })['X-Request-Id'],
    buildZcodeHeaders({ device_mid: 'device-a' })['X-Request-Id'])
})
import assert from 'node:assert/strict'

import { buildZcodeHeaders, compareZcodeAppVersion, modelMinAppVersion, nextUtc8DayStartMs, resetGatedMinAppVersion, toEpochMs, zcodeVersionGatedAppVersion, ZCODE_VERSION_GATED_MIN_APP_VERSION, ZCODE_FALLBACK_MODELS } from '../lib/upstream.js'
import { mergeModelSources } from '../lib/model-catalog.js'
import {
  classifyUpstreamError,
  concurrencyRetryDelayMs,
  describeUpstreamError,
  isZcodeQuotaExhausted,
} from '../lib/errors.js'

test('buildZcodeHeaders: X-Device-Mid 与 anthropic-version 必定下发', () => {
  const headers = buildZcodeHeaders({ device_mid: 'dev-1', app_version: '3.14.3' })
  assert.equal(headers['X-Device-Mid'], 'dev-1')
  assert.equal(headers['anthropic-version'], '2023-06-01')
  assert.equal(headers['User-Agent'], 'ZCode/3.14.3')
  assert.equal(headers['Authorization'], undefined)
  assert.equal(headers['x-aliyun-captcha-verify-param'], undefined)
})

test('buildZcodeHeaders: captcha 与 authorization 只在传入时出现', () => {
  const headers = buildZcodeHeaders(
    { device_mid: 'dev-1' },
    { authorization: 'Bearer jwt', captcha: { param: 'p', region: 'cn' } },
  )
  assert.equal(headers['Authorization'], 'Bearer jwt')
  assert.equal(headers['x-aliyun-captcha-verify-param'], 'p')
  assert.equal(headers['x-aliyun-captcha-verify-region'], 'cn')
})

test('classifyUpstreamError: 3009 是并发限流，不是额度用尽', () => {
  const body = '{"code":3009,"msg":"model concurrency limit exceeded"}'
  assert.equal(classifyUpstreamError(429, body), 'concurrency')
  assert.equal(isZcodeQuotaExhausted(body), false)
})

test('classifyUpstreamError: 1005 / 1113 都算额度用尽', () => {
  assert.equal(classifyUpstreamError(429, '{"code":1005,"msg":"exceed quota limit"}'), 'quota')
  assert.equal(classifyUpstreamError(200, '{"code":1113,"msg":"余额不足"}'), 'quota')
})

test('classifyUpstreamError: 3007 换 captcha，3012 不重试，401 需重新登录', () => {
  assert.equal(classifyUpstreamError(403, '{"code":3007,"msg":"captcha verify failed"}'), 'captcha')
  assert.equal(classifyUpstreamError(403, '{"code":3012,"msg":"request has been blocked due to unusual activity."}'), 'risk')
  assert.equal(classifyUpstreamError(401, ''), 'auth')
  assert.equal(classifyUpstreamError(500, 'boom'), 'other')
})

test('describeUpstreamError: 3012 必须带冷却惩罚告警', () => {
  const text = describeUpstreamError(403, '{"code":3012,"msg":"unusual activity"}')
  assert.match(text, /3012/)
  assert.match(text, /请勿连续重试/)
})

test('concurrencyRetryDelayMs: 线性退避 1500 / 3000', () => {
  assert.equal(concurrencyRetryDelayMs(0), 1500)
  assert.equal(concurrencyRetryDelayMs(1), 3000)
})

test('toEpochMs: 秒级时间戳归一成毫秒（否则刚登录就报超时）', () => {
  assert.equal(toEpochMs(1_790_746_234), 1_790_746_234_000)
  assert.equal(toEpochMs(1_790_746_234_000), 1_790_746_234_000)
  assert.equal(toEpochMs(0), 0)
})

test('nextUtc8DayStartMs: 返回下一个 UTC+8 零点', () => {
  const at = new Date('2026-10-23T12:00:00Z') // = 2026-10-23 20:00 +08
  const next = nextUtc8DayStartMs(at)
  assert.equal(new Date(next).toISOString(), '2026-10-23T16:00:00.000Z')
})

/** fetchBalance 的假 fetch（固定响应）。 */
function fakeFetch(payload, status = 200) {
  return async () => ({
    ok: status >= 200 && status < 300,
    status,
    json: async () => payload,
  })
}

test('fetchBalance: balances 汇总剩余/总量（现行行为不变）', async () => {
  const { fetchBalance } = await import('../lib/upstream-api.js')
  const balance = await fetchBalance({ zcode_jwt: 'j', device_mid: 'd' }, fakeFetch({
    code: 0,
    data: {
      server_time: 1_793_021_836,
      plans: [],
      balances: [
        { show_name: 'GLM-5.3', unit_type: 'token', total_units: 8_000_000, used_units: 123_956, remaining_units: 7_876_044, available_units: 7_876_044 },
      ],
    },
  }))
  assert.equal(balance.remaining, 7_876_044)
  assert.equal(balance.total, 8_000_000)
  assert.equal(balance.planName, 'GLM-5.3')
  assert.equal(balance.pending, undefined, '无未生效权益时不下发 pending 键')
})

test('fetchBalance: 未生效的 plan entitlement 进 pending（23 点启用 3 亿包实测形状）', async () => {
  const { fetchBalance } = await import('../lib/upstream-api.js')
  // 2026-10-26 21:37 实测响应：balances 为空，额度在 plans[].entitlements 里，
  // effective_at = 1793026800（23:00:00 +08）晚于 server_time。
  const balance = await fetchBalance({ zcode_jwt: 'j', device_mid: 'd' }, fakeFetch({
    code: 0,
    data: {
      server_time: 1_793_021_836,
      plans: [
        {
          plan_id: 'zcode-v3-start-plan-nt-1026',
          name: 'ZCODE GLOBAL BUILD',
          status: 'active',
          starts_at: 1_793_019_869,
          ends_at: 1_793_062_800,
          entitlements: [
            {
              entitlement_id: 'ent-1',
              show_name: 'GLM-5.3-Flash',
              meter: 'model_usage',
              unit_type: 'token',
              capabilities: ['model:glm-5.3-flash'],
              grant_units: 300_000_000,
              period: 'one_time',
              priority: 101,
              effective_at: 1_793_026_800,
            },
          ],
        },
      ],
      balances: [],
    },
  }))
  assert.equal(balance.remaining, 0)
  assert.equal(balance.total, 0)
  assert.equal(balance.pending?.length, 1)
  assert.equal(balance.pending[0].showName, 'GLM-5.3-Flash')
  assert.equal(balance.pending[0].grantUnits, 300_000_000)
  assert.equal(balance.pending[0].effectiveAt, 1_793_026_800_000, '秒级时间戳必须归一成毫秒')
  assert.equal(balance.pending[0].planId, 'zcode-v3-start-plan-nt-1026')
})

test('fetchBalance: 已生效的 entitlement 不进 pending（balances 已覆盖）', async () => {
  const { fetchBalance } = await import('../lib/upstream-api.js')
  const balance = await fetchBalance({ zcode_jwt: 'j', device_mid: 'd' }, fakeFetch({
    code: 0,
    data: {
      server_time: 1_793_026_800, // 恰好等于 effective_at
      plans: [
        {
          plan_id: 'p',
          entitlements: [{ show_name: 'X', grant_units: 100, effective_at: 1_793_026_800 }],
        },
      ],
      balances: [{ show_name: 'X', total_units: 100, remaining_units: 100 }],
    },
  }))
  assert.equal(balance.pending, undefined)
  assert.equal(balance.remaining, 100)
})

test('fetchBalance: grant_units 非正数 / 缺 effective_at 的条目跳过，多条按到点时间排序', async () => {
  const { fetchBalance } = await import('../lib/upstream-api.js')
  const balance = await fetchBalance({ zcode_jwt: 'j', device_mid: 'd' }, fakeFetch({
    code: 0,
    data: {
      server_time: 1_000,
      plans: [
        {
          plan_id: 'p',
          entitlements: [
            { show_name: 'later', grant_units: 50, effective_at: 3_000 },
            { show_name: 'zero', grant_units: 0, effective_at: 2_000 },
            { show_name: 'no-time', grant_units: 70 },
            { show_name: 'earlier', grant_units: 10, effective_at: 2_000 },
          ],
        },
      ],
      balances: [],
    },
  }))
  assert.equal(balance.pending?.length, 2, '零额度与缺时间的要跳过')
  assert.deepEqual(balance.pending.map((item) => item.showName), ['earlier', 'later'])
})

test('fetchBalance: 企业版形态不变（不解析 pending）', async () => {
  const { fetchBalance } = await import('../lib/upstream-api.js')
  const balance = await fetchBalance({ zcode_jwt: 'j', device_mid: 'd' }, fakeFetch({
    code: 0,
    data: { displayMode: 'enterprise', plans: [{ entitlements: [{ grant_units: 5, effective_at: 9_999 }] }] },
  }))
  assert.equal(balance.enterprise, true)
  assert.equal(balance.pending, undefined)
})

test('fetchBalance: expires_at 秒级归一成毫秒，且只汇总还有余额的桶', async () => {
  const { fetchBalance } = await import('../lib/upstream-api.js')
  // 2026-10-26 实测：两个桶的 expires_at 都是 1793030399（当天 23:59:59 +08）
  const balance = await fetchBalance({ zcode_jwt: 'j', device_mid: 'd' }, fakeFetch({
    code: 0,
    data: {
      server_time: 1_793_022_000,
      plans: [],
      balances: [
        { show_name: 'GLM-5.3', total_units: 3_000_000, used_units: 0, remaining_units: 3_000_000, available_units: 3_000_000, expires_at: 1_793_030_399 },
        { show_name: 'GLM-5.3-Flash', total_units: 5_000_000, used_units: 5_000_000, remaining_units: 0, available_units: 0, expires_at: 1_800_000_000 },
      ],
    },
  }))
  assert.equal(balance.expiresAt, 1_793_030_399_000, '秒级必须归一成毫秒（否则界面显示 1970）')
  /**
   * 已用光的 Flash 桶（expires_at 更晚）不能参与顶层汇总 —— 否则会给出
   * 「一个空桶的到期时间」，误导用户以为还有额度。
   */
  assert.notEqual(balance.expiresAt, 1_800_000_000_000)
  assert.equal(balance.buckets[1].expiresAt, 1_800_000_000_000, '每个桶仍保留自己的到期时间')
})

test('fetchBalance: 所有桶都用光时不给顶层 expiresAt', async () => {
  const { fetchBalance } = await import('../lib/upstream-api.js')
  const balance = await fetchBalance({ zcode_jwt: 'j', device_mid: 'd' }, fakeFetch({
    code: 0,
    data: {
      server_time: 1_793_022_000,
      plans: [],
      balances: [
        { show_name: 'X', total_units: 100, used_units: 100, remaining_units: 0, available_units: 0, expires_at: 1_793_030_399 },
      ],
    },
  }))
  assert.equal(balance.expiresAt, undefined)
  assert.equal(balance.remaining, 0)
})

test('fetchBalance: 未生效权益带上 plan 的 ends_at 作为到期时间', async () => {
  const { fetchBalance } = await import('../lib/upstream-api.js')
  const balance = await fetchBalance({ zcode_jwt: 'j', device_mid: 'd' }, fakeFetch({
    code: 0,
    data: {
      server_time: 1_793_021_836,
      plans: [
        {
          plan_id: 'p1',
          ends_at: 1_793_062_800,
          entitlements: [{ show_name: 'GLM-5.3-Flash', grant_units: 300_000_000, effective_at: 1_793_026_800 }],
        },
      ],
      balances: [],
    },
  }))
  assert.equal(balance.pending[0].expiresAt, 1_793_062_800_000)
})

test('fetchBalance: 多桶按到期时间升序、空桶沉底（逐桶到期时间供面板分条显示）', async () => {
  const { fetchBalance } = await import('../lib/upstream-api.js')
  const now = Math.floor(Date.now() / 1000)
  const balance = await fetchBalance({ zcode_jwt: 'j', device_mid: 'd' }, fakeFetch({
    code: 0,
    data: {
      server_time: now,
      balances: [
        { plan_id: 'late', show_name: '晚到期', total_units: 1000, remaining_units: 500, expires_at: now + 7 * 86_400 },
        { plan_id: 'empty', show_name: '空桶', total_units: 1000, remaining_units: 0, expires_at: now + 86_400 },
        { plan_id: 'soon', show_name: '早到期', total_units: 2000, remaining_units: 800, expires_at: now + 3 * 86_400 },
      ],
    },
  }))
  assert.deepEqual(
    balance.buckets.map((b) => b.planId),
    ['soon', 'late', 'empty'],
    '有余额的桶按到期升序，空桶沉底',
  )
  assert.equal(balance.expiresAt, (now + 3 * 86_400) * 1000, '顶层 expiresAt = 最早到期的有余额桶')
  /** 每个桶带自己的数值与到期时间（面板分条用）。 */
  for (const b of balance.buckets) {
    assert.equal(typeof b.remainingUnits, 'number')
    assert.equal(typeof b.totalUnits, 'number')
    assert.ok(b.expiresAt > Date.now())
  }
})

test('fetchBalance: 单桶时行为不变（buckets 仍下发，面板走汇总条）', async () => {
  const { fetchBalance } = await import('../lib/upstream-api.js')
  const now = Math.floor(Date.now() / 1000)
  const balance = await fetchBalance({ zcode_jwt: 'j', device_mid: 'd' }, fakeFetch({
    code: 0,
    data: {
      server_time: now,
      balances: [{ plan_id: 'p', show_name: 'GLM', total_units: 100, remaining_units: 40, expires_at: now + 3600 }],
    },
  }))
  assert.equal(balance.buckets.length, 1)
  assert.equal(balance.remaining, 40)
  assert.equal(balance.total, 100)
})

// ── 版本门控（服务端会随官方版本抬高下限，见 upstream.js 的观测表）──

test('版本门控: marketing/claim 的 app_version 与下限取较大者', () => {
  /**
   * 防御顺序污染（issue #6 修复时暴露）：任何早于本文件的测试若真发了
   * 版本探测（e2e 的 `apply()` 不 stub 就会），运行期门控会被抬高且跨文件
   * 存活 —— 断言「初值 = 编译期常量」前必须先复位。
   */
  resetGatedMinAppVersion()
  /** 凭据旧版本 → 抬到门控下限（低版本投放恒空、claim 1004）。 */
  assert.equal(zcodeVersionGatedAppVersion({ app_version: '3.14.3' }), ZCODE_VERSION_GATED_MIN_APP_VERSION)
  assert.equal(zcodeVersionGatedAppVersion({ app_version: '3.16.2' }), ZCODE_VERSION_GATED_MIN_APP_VERSION)
  /**
   * 2026-11-28 抓包消融（zcode_解析结果）修正了 1.0.5 及以前的结论：
   * 推理端点同样按版本门控 —— 3.18.2 及以下返回 200 + 64 字节静默空体，
   * 3.19.0 起才是真实 SSE。旧值 3.17.2 是在「没有官方 system 块」的
   * 前提下取的，那时 3012 掩盖了版本闸门。
   */
  assert.equal(zcodeVersionGatedAppVersion({ app_version: '3.16.3' }), ZCODE_VERSION_GATED_MIN_APP_VERSION)
  assert.equal(ZCODE_VERSION_GATED_MIN_APP_VERSION, '4.2.0')
  /** 凭据更新 → 用它自己的版本（向前兼容，不降级）。 */
  assert.equal(zcodeVersionGatedAppVersion({ app_version: '4.3.0' }), '4.3.0')
  /** 缺失/脏值 → 门控下限（脏值还会让 Headers() 抛 TypeError，必须挡住）。 */
  assert.equal(zcodeVersionGatedAppVersion({}), ZCODE_VERSION_GATED_MIN_APP_VERSION)
  assert.equal(zcodeVersionGatedAppVersion({ app_version: '3.16.3-beta.1' }), ZCODE_VERSION_GATED_MIN_APP_VERSION)
  assert.equal(zcodeVersionGatedAppVersion({ app_version: '3.016.3' }), ZCODE_VERSION_GATED_MIN_APP_VERSION)
  assert.equal(zcodeVersionGatedAppVersion({ app_version: '3.16.3\r\nX-Injected: 1' }), ZCODE_VERSION_GATED_MIN_APP_VERSION)
})

test('版本门控: buildZcodeHeaders 的 appVersion 覆盖只影响本次请求头', () => {
  const cred = { device_mid: 'dev-1', app_version: '3.14.3' }
  /** 不传 = 凭据版本（推理路径维持既有消融矩阵口径）。 */
  assert.equal(buildZcodeHeaders(cred)['X-ZCode-App-Version'], '3.14.3')
  /** 门控路径显式传 = 抬版本，且不改凭据。 */
  assert.equal(
    buildZcodeHeaders(cred, { appVersion: zcodeVersionGatedAppVersion(cred) })['X-ZCode-App-Version'],
    ZCODE_VERSION_GATED_MIN_APP_VERSION,
  )
  assert.equal(cred.app_version, '3.14.3', '凭据本身绝不被改写')
})

test('版本门控: 点分版本比较（缺失段按 0）', () => {
  assert.equal(compareZcodeAppVersion('3.14.3', '3.16.3'), -1)
  assert.equal(compareZcodeAppVersion('3.16.3', '3.16.3'), 0)
  assert.equal(compareZcodeAppVersion('3.17', '3.16.3'), 1)
  assert.equal(compareZcodeAppVersion('3.16', '3.16.3'), -1)
})

test('分模型版本下限：GLM-5.4 要求 ≥ 4.2.0（≤4.0.0 被静默丢弃，2026-12-12 重新消融）', () => {
  resetGatedMinAppVersion()
  /**
   * 版本闸门**分模型**：GLM-5.4 在更低版本下有权益仍被 200 + code:0 静默丢弃。
   * 2026-12-05 消融测得边界 4.0.0；2026-12-12 服务端再次抬高，4.0.0 也开始
   * 静默丢弃（GLM-5.3-Flash 同样受影响），需 ≥ 4.2.0 才出流。
   */
  assert.equal(modelMinAppVersion('GLM-5.4'), '4.2.0')
  assert.equal(modelMinAppVersion('GLM-5.3-Flash'), '3.19.0')
  assert.equal(modelMinAppVersion('GLM-5.3'), '3.19.0')
  /** 钉定后缀剥离 + 大小写不敏感。 */
  assert.equal(modelMinAppVersion('glm-5.4@acct:e0a5a1f6'), '4.2.0')
  /** 未知模型 → undefined（退回全局下限）。 */
  assert.equal(modelMinAppVersion('不存在的模型'), undefined)
  assert.equal(modelMinAppVersion(undefined), undefined)

  /** 全局下限 4.2.0 + 模型下限 4.2.0 → 推理请求用 4.2.0。 */
  const cred = { app_version: '3.14.3' }
  assert.equal(zcodeVersionGatedAppVersion(cred, modelMinAppVersion('GLM-5.4')), '4.2.0')
  /** 老模型不受影响：仍用全局下限。 */
  assert.equal(zcodeVersionGatedAppVersion(cred, modelMinAppVersion('GLM-5.3-Flash')), ZCODE_VERSION_GATED_MIN_APP_VERSION)
  /** 模型下限低于全局下限时取较大者（不降级）。 */
  assert.equal(zcodeVersionGatedAppVersion(cred, '3.0.1'), ZCODE_VERSION_GATED_MIN_APP_VERSION)
  /** 脏的模型下限被忽略（防注入）。 */
  assert.equal(zcodeVersionGatedAppVersion(cred, '4.0.0\r\nX-Injected: 1'), ZCODE_VERSION_GATED_MIN_APP_VERSION)
  /** 凭据版本更高时优先凭据。 */
  assert.equal(zcodeVersionGatedAppVersion({ app_version: '5.0.0' }, modelMinAppVersion('GLM-5.4')), '5.0.0')
})

test('模型合并：目录 ∪ 权益（GLM-5.4 只在权益里出现）', () => {
  const remote = [
    { id: 'GLM-5.3', name: 'GLM-5.3', contextWindow: 1_000_000, maxTokens: 128_000, supportsImage: false },
    { id: 'GLM-5.3-Flash', name: 'GLM-5.3-Flash', contextWindow: 1_000_000, maxTokens: 128_000, supportsImage: true },
  ]
  const entitled = [{ id: 'GLM-5.4', availableUnits: 100_000_000, totalUnits: 100_000_000 }]

  /** 'auto'（默认）：目录 ∪ 权益，权益-only 的 id 用兜底表补元数据。 */
  const auto = mergeModelSources({ remote, entitled, whitelist: 'auto', fallback: ZCODE_FALLBACK_MODELS })
  assert.deepEqual(auto.map((model) => model.id), ['GLM-5.3', 'GLM-5.3-Flash', 'GLM-5.4'])
  const glm54 = auto.find((model) => model.id === 'GLM-5.4')
  assert.equal(glm54.minAppVersion, '4.2.0', '权益-only 模型从兜底表拿到分模型版本下限')
  assert.equal(glm54.entitledUnits, 100_000_000)
  assert.equal(glm54.reasoningLevels !== undefined, true, '元数据完整，宿主选档不炸')

  /** 显式数组 = 白名单（交集）；交集为空回退全量。 */
  const filtered = mergeModelSources({ remote, entitled, whitelist: ['GLM-5.3-Flash'], fallback: ZCODE_FALLBACK_MODELS })
  assert.deepEqual(filtered.map((model) => model.id), ['GLM-5.3-Flash'])
  const full = mergeModelSources({ remote, entitled, whitelist: ['不存在'], fallback: ZCODE_FALLBACK_MODELS })
  assert.equal(full.length, 3)

  /** 目录与权益重叠：不产生重复行，权益量写进已有条目。 */
  const overlap = mergeModelSources({
    remote: [{ id: 'GLM-5.3-Flash', name: 'GLM-5.3-Flash' }],
    entitled: [{ id: 'GLM-5.3-Flash', availableUnits: 5000 }],
    whitelist: 'auto',
  })
  assert.deepEqual(overlap.map((model) => model.id), ['GLM-5.3-Flash'])
  assert.equal(overlap[0].entitledUnits, 5000)

  /** 无损 JSON：合并结果不得含 undefined 属性（状态工具深比较会拒）。 */
  for (const entry of auto) {
    assert.equal(JSON.parse(JSON.stringify(entry)).entitledUnits !== undefined, entry.entitledUnits !== undefined)
  }
  const sparse = mergeModelSources({ remote: [], entitled: [{ id: 'X' }], whitelist: 'auto' })
  assert.equal('entitledUnits' in sparse[0], false)
})

/**
 * GLM-5.4 的兜底元数据是**实测值**（2026-12-05 对 zcode-plan/anthropic 端点消融）。
 *
 * 目录（`builtinModels`）至今没有它，唯一能拿到 id 的 `/api/anthropic/v1/models`
 * 只回 id/display_name/created_at、还要 API Key（我们的 jwt 是 401）。所以这几个
 * 字段只能硬编码 —— 一旦有人"顺手对齐"成 5.3 的值，视觉与档位会当场退化。
 */
test('兜底表 GLM-5.4：实测元数据（视觉 / 七档 / 131072 上限）不被对齐掉', () => {
  const glm54 = ZCODE_FALLBACK_MODELS.find((model) => model.id === 'GLM-5.4')
  assert.ok(glm54, '兜底表必须有 GLM-5.4（权益-only 模型全靠它补元数据）')

  /** 视觉：渲染数字图 7→"7"、3→"3"，无图时模型自述看不到图。 */
  assert.equal(glm54.supportsImage, true, 'GLM-5.4 实测有视觉；写成 false 会让带图请求退化成占位文本')

  /** 思考档位：七档逐一出流，且 thinking 量随档位递增（none 94 字符 → max 194 字符）。 */
  assert.deepEqual(glm54.reasoningLevels, ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'])
  assert.equal(glm54.defaultReasoningLevel, 'max')
  /** 宿主要求每个档位 id 唯一且非空，且 defaultEffort 必须落在 levels 里。 */
  assert.equal(new Set(glm54.reasoningLevels).size, glm54.reasoningLevels.length)
  assert.ok(glm54.reasoningLevels.includes(glm54.defaultReasoningLevel))

  /**
   * maxTokens 取 128000（与官方目录其他模型的 maxCompletionTokens 对齐），
   * 服务端硬上限是 131072（`max_tokens=200000` 回 1210）。**不得超过 131072**。
   */
  assert.equal(glm54.maxTokens, 128_000)
  assert.ok(glm54.maxTokens <= 131_072, '超过服务端上限会直接 1210 拒单')

  /** 上下文：破坏前缀缓存后二分，966238 tokens 通过、再往上 1261。取整到 1M。 */
  assert.equal(glm54.contextWindow, 1_000_000)

  /** 版本闸门：3.19.0/3.20.0/4.0.0 静默丢弃，4.2.0 出流（2026-12-12 重新消融）。 */
  assert.equal(glm54.minAppVersion, '4.2.0')
})

/**
 * 迁移提示（`draftModelMigration.targetModelId`）是**第三路** id 来源（1.0.8）。
 *
 * GLM-5.4 不在 `builtinModels` 里；此前只能靠 `billing/balances` 权益发现它 ——
 * 权益接口挂掉（429 / 空壳）或该账号还没领到那份额度时，新模型就整个消失。
 */
test('模型合并：迁移提示补上目录/权益都缺的 id（权益挂掉时新模型仍在）', () => {
  const remote = [{ id: 'GLM-5.3', name: 'GLM-5.3', maxTokens: 128_000 }]

  /** 权益为空（接口挂掉）+ 只有迁移提示 → GLM-5.4 仍出现在生效目录。 */
  const hintOnly = mergeModelSources({ remote, entitled: [], hinted: ['GLM-5.4'], whitelist: 'auto', fallback: ZCODE_FALLBACK_MODELS })
  assert.deepEqual(hintOnly.map((model) => model.id), ['GLM-5.3', 'GLM-5.4'])
  const fromHint = hintOnly.find((model) => model.id === 'GLM-5.4')
  assert.equal(fromHint.supportsImage, true, '迁移提示只有 id，元数据必须从兜底表补')
  assert.equal(fromHint.minAppVersion, '4.2.0')

  /** 权益已有同 id 时：不产生重复行，且**保留权益余量**（权威序：目录 > 权益 > 提示）。 */
  const both = mergeModelSources({
    remote,
    entitled: [{ id: 'GLM-5.4', availableUnits: 100_000_000 }],
    hinted: ['GLM-5.4'],
    whitelist: 'auto',
    fallback: ZCODE_FALLBACK_MODELS,
  })
  assert.deepEqual(both.map((model) => model.id), ['GLM-5.3', 'GLM-5.4'])
  assert.equal(both.find((model) => model.id === 'GLM-5.4').entitledUnits, 100_000_000)

  /** 目录已收录同 id 时：目录元数据压过兜底表，提示不得覆盖它。 */
  const fromCatalog = mergeModelSources({
    remote: [{ id: 'GLM-5.4', name: 'GLM-5.4', maxTokens: 65_536, supportsImage: false }],
    entitled: [],
    hinted: ['GLM-5.4'],
    whitelist: 'auto',
    fallback: ZCODE_FALLBACK_MODELS,
  })
  assert.equal(fromCatalog.length, 1)
  assert.equal(fromCatalog[0].maxTokens, 65_536, '目录收录后以目录为准')

  /** 脏提示（空串 / 非字符串）一律忽略；大小写只用来去重。 */
  const dirty = mergeModelSources({ remote, entitled: [], hinted: ['', '   ', undefined, null, 42], whitelist: 'auto' })
  assert.deepEqual(dirty.map((model) => model.id), ['GLM-5.3'])
  const dupes = mergeModelSources({ remote, entitled: [], hinted: ['glm-5.4', 'GLM-5.4'], whitelist: 'auto', fallback: ZCODE_FALLBACK_MODELS })
  assert.deepEqual(dupes.map((model) => model.id), ['GLM-5.3', 'GLM-5.4'])

  /** 白名单同样作用于提示那一路（交集为空回退全量，与旧语义一致）。 */
  const filtered = mergeModelSources({ remote, entitled: [], hinted: ['GLM-5.4'], whitelist: ['GLM-5.3'], fallback: ZCODE_FALLBACK_MODELS })
  assert.deepEqual(filtered.map((model) => model.id), ['GLM-5.3'])
})
