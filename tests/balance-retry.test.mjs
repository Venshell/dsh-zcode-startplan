/**
 * 余额失败重试，以及「重试耗尽 ≠ 剩余 0」。
 *
 * 1.0.1：`undefined` 表示拿不到余额，面板显示「余额不可用」，
 * `/routing` 走 5 分钟失败退避（`available: null`，`source: failed`）。
 * 把失败收成 `{ remaining: 0 }` 会让面板和 CLI 显示「剩余 0/0」，
 * 并把成功形态的空余额写进和徽标共用的缓存。
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { fetchBalance, fetchClaimedPlans } from '../lib/upstream-api.js'
import { makeManageRoutes } from '../lib/manage-routes.js'
import { AccountPool, SqliteStore } from '../lib/pool.js'

const CREDENTIAL = { zcode_jwt: 'jwt-probe', device_mid: 'dev-probe', user_id: 'u-probe', app_version: '3.14.3' }
const BALANCE_URL = 'https://zcode.z.ai/api/v1/zcode-plan/billing/balance?app_version=4.0.0'

function httpResult(status, body) {
  return {
    ok: status >= 200 && status < 300,
    status,
    async json() {
      if (typeof body === 'string') {
        if (body.length === 0) throw new SyntaxError('empty')
        return JSON.parse(body)
      }
      return body
    },
    async text() {
      return typeof body === 'string' ? body : JSON.stringify(body)
    },
  }
}

function recordingFetch(respond) {
  const calls = []
  const fetchImpl = async (url) => {
    calls.push({ url: String(url), at: Date.now() })
    const result = await respond(calls.length)
    if (result instanceof Error) throw result
    return result
  }
  return { calls, fetchImpl }
}

function makeReqRes(url) {
  const req = {
    method: 'GET',
    url,
    socket: { remoteAddress: '127.0.0.1' },
    headers: { host: '127.0.0.1:58962' },
    on() {
      return req
    },
    destroy() {},
  }
  let captured
  let status = 200
  const res = {
    writeHead(code) {
      status = code
    },
    end(text) {
      captured = text
    },
    get status() {
      return status
    },
    get body() {
      return captured === undefined ? undefined : JSON.parse(captured)
    },
  }
  return { req, res }
}

async function call(routes, path, url) {
  const route = routes.find((item) => item.path === path)
  assert.ok(route !== undefined, `没有注册 ${path}`)
  const { req, res } = makeReqRes(url)
  await route.handler(req, res)
  return res
}

async function withPool(fn) {
  const dir = mkdtempSync(join(tmpdir(), 'zsp-balance-retry-'))
  const store = await new SqliteStore(join(dir, 'accounts.db'))
  try {
    await fn(new AccountPool({ store }))
  } finally {
    store.close()
    rmSync(dir, { recursive: true, force: true })
  }
}

function assertBalanceUrl(calls) {
  assert.ok(calls.length > 0)
  for (const call of calls) {
    assert.equal(call.url, BALANCE_URL, call.url)
  }
}

const healthy = () => httpResult(200, {
  code: 0,
  data: {
    server_time: Math.floor(Date.now() / 1000),
    plans: [],
    balances: [{
      plan_id: '0817',
      show_name: 'ZCode Start Plan',
      unit_type: 'token',
      total_units: 8_000_000,
      used_units: 0,
      remaining_units: 8_000_000,
      available_units: 8_000_000,
      expires_at: Math.floor(Date.now() / 1000) + 86_400,
    }],
  },
})

test('fetchBalance: 429 / 401 / 缺 data 重试耗尽后仍是 undefined，不带 remaining:0', async () => {
  const cases = [
    { name: '429', respond: () => httpResult(429, { code: 429 }) },
    { name: '401', respond: () => httpResult(401, { code: 401 }) },
    { name: '200-no-data', respond: () => httpResult(200, { code: 0 }) },
    { name: '200-data-null', respond: () => httpResult(200, { code: 0, data: null }) },
    { name: '200-empty', respond: () => httpResult(200, '') },
    { name: '200-data-object', respond: () => httpResult(200, { code: 0, data: {} }) },
    { name: '200-data-array', respond: () => httpResult(200, { code: 0, data: [] }) },
    { name: '200-data-zero', respond: () => httpResult(200, { code: 0, data: 0 }) },
    { name: '200-data-string', respond: () => httpResult(200, { code: 0, data: '' }) },
  ]
  await Promise.all(cases.map(async (item) => {
    const recorded = recordingFetch(item.respond)
    const balance = await fetchBalance(CREDENTIAL, recorded.fetchImpl)
    assert.equal(balance, undefined, item.name)
    assert.equal(recorded.calls.length, 3, item.name)
    assertBalanceUrl(recorded.calls)
    const gaps = recorded.calls.slice(1).map((call, index) => call.at - recorded.calls[index].at)
    assert.ok(gaps[0] >= 1_400 && gaps[0] < 6_000, `${item.name} 第一次间隔 ${gaps[0]}`)
    assert.ok(gaps[1] >= 2_800 && gaps[1] < 9_000, `${item.name} 第二次间隔 ${gaps[1]}`)
  }))
})

test('fetchBalance: 第一次 429、第二次 200 使用真实余额', async () => {
  const recorded = recordingFetch((n) => (n === 1 ? httpResult(429, { code: 429 }) : healthy()))
  const started = Date.now()
  const balance = await fetchBalance(CREDENTIAL, recorded.fetchImpl)
  assert.equal(recorded.calls.length, 2)
  assert.ok(Date.now() - started >= 1_400, '失败后要等约 1.5s 再试')
  assert.equal(balance.remaining, 8_000_000)
  assert.equal(balance.total, 8_000_000)
  assert.equal(balance.unavailable, undefined)
  assert.equal(balance.buckets[0].planId, '0817')
  assert.equal(balance.buckets[0].showName, 'ZCode Start Plan')
  assertBalanceUrl(recorded.calls)
})

test('fetchClaimedPlans: 与余额共用带 app_version 的 URL；响应里有 0817 才解析出 Start Plan', async () => {
  const seen = []
  const plans = await fetchClaimedPlans(CREDENTIAL, async (url) => {
    seen.push(String(url))
    return httpResult(200, {
      code: 0,
      data: {
        server_time: Math.floor(Date.now() / 1000),
        plans: [{
          plan_id: '0817',
          name: 'ZCode Start Plan',
          status: 'active',
          entitlements: [
            { show_name: 'GLM-5.4', unit_type: 'token', grant_units: 3_000_000, effective_at: 1_764_000_000 },
          ],
        }],
      },
    })
  })
  assert.deepEqual(seen, [BALANCE_URL])
  assert.equal(plans.get('0817').name, 'ZCode Start Plan')
  assert.equal(plans.get('0817').grantUnits, 3_000_000)

  const missed = []
  const without = await fetchClaimedPlans(CREDENTIAL, async (url) => {
    missed.push(String(url))
    return httpResult(200, { code: 0, data: { plans: [{ plan_id: '1127', name: 'Weekly', status: 'active' }] } })
  })
  assert.equal(without.has('0817'), false)
  assert.equal(without.has('1127'), true)
  assert.equal(missed.length, 1)
})

test('重试耗尽：/balance 不是剩余 0，/routing 不把失败缓存成额度用尽', async () => {
  await withPool(async (pool) => {
    const added = pool.add(CREDENTIAL, 'probe').entry
    const recorded = recordingFetch(() => httpResult(429, { code: 429 }))
    const routes = makeManageRoutes({
      pool,
      fetchBalance: (credential) => fetchBalance(credential, recorded.fetchImpl),
      settings: {},
      log() {},
    })
    const balance = await call(routes, '/api/zcode-start-plan/balance', `/api/zcode-start-plan/balance?id=${added.id}`)
    assert.equal(balance.status, 200)
    assert.equal(balance.body.balance, null, '失败必须是余额不可用，而不是剩余 0')
    assert.equal(JSON.stringify(balance.body).includes('"remaining":0'), false)

    await call(routes, '/api/zcode-start-plan/routing', '/api/zcode-start-plan/routing')
    await new Promise((resolve) => setTimeout(resolve, 30))
    const routing = await call(routes, '/api/zcode-start-plan/routing', '/api/zcode-start-plan/routing')
    const quota = routing.body.accounts[0].quota
    assert.equal(quota.source, 'failed')
    assert.equal(quota.available, null)
    assert.equal(quota.usable, null)
    assert.equal(routing.body.accounts[0].usedRatio, null)
    assert.equal(recorded.calls.length, 3, '/balance 已把失败写入缓存，/routing 不应再打余额接口')
  })
})

test('429 后 200：/balance 用真实余额，缓存记为有额度', async () => {
  await withPool(async (pool) => {
    const added = pool.add(CREDENTIAL, 'probe').entry
    const recorded = recordingFetch((n) => (n === 1 ? httpResult(429, { code: 429 }) : healthy()))
    const routes = makeManageRoutes({
      pool,
      fetchBalance: (credential) => fetchBalance(credential, recorded.fetchImpl),
      settings: {},
      log() {},
    })
    const balance = await call(routes, '/api/zcode-start-plan/balance', `/api/zcode-start-plan/balance?id=${added.id}`)
    assert.equal(balance.body.balance.remaining, 8_000_000)
    assert.equal(balance.body.balance.total, 8_000_000)
    assert.equal(balance.body.balance.planName, 'ZCode Start Plan')

    await new Promise((resolve) => setTimeout(resolve, 20))
    const routing = await call(routes, '/api/zcode-start-plan/routing', '/api/zcode-start-plan/routing')
    const quota = routing.body.accounts[0].quota
    assert.equal(quota.source, 'upstream')
    assert.equal(quota.available, true)
    assert.equal(quota.usable, true)
    assert.equal(recorded.calls.length, 2)
  })
})

test('fetchBalance: 空 balances 是用尽，只请求一次', async () => {
  const recorded = recordingFetch(() => httpResult(200, { code: 0, data: { balances: [] } }))
  const balance = await fetchBalance(CREDENTIAL, recorded.fetchImpl)
  assert.equal(recorded.calls.length, 1)
  assert.equal(balance.remaining, 0)
  assert.equal(balance.total, 0)
  assert.equal(balance.enterprise, undefined)
})

test('fetchBalance: 网络错误会重试，三次都失败才抛出', async () => {
  const recorded = recordingFetch(() => new Error('ECONNRESET'))
  await assert.rejects(() => fetchBalance(CREDENTIAL, recorded.fetchImpl), /ECONNRESET/)
  assert.equal(recorded.calls.length, 3)
  assertBalanceUrl(recorded.calls)
})

test('fetchBalance: 第一次网络错误、第二次 200 使用真实余额', async () => {
  const recorded = recordingFetch((n) => (n === 1 ? new Error('ECONNRESET') : healthy()))
  const balance = await fetchBalance(CREDENTIAL, recorded.fetchImpl)
  assert.equal(balance.remaining, 8_000_000)
  assert.equal(recorded.calls.length, 2)
})

test('fetchBalance: 先收到 429 再遇到网络错误，耗尽后仍是 undefined', async () => {
  const recorded = recordingFetch((n) => (n === 1 ? httpResult(429, { code: 429 }) : new Error('ECONNRESET')))
  const balance = await fetchBalance(CREDENTIAL, recorded.fetchImpl)
  assert.equal(balance, undefined)
  assert.equal(recorded.calls.length, 3)
})

test('fetchClaimedPlans: 429 重试耗尽后是空 Map；空 plans 不重试', async () => {
  const limited = recordingFetch(() => httpResult(429, { code: 429 }))
  const missed = await fetchClaimedPlans(CREDENTIAL, limited.fetchImpl)
  assert.equal(missed.size, 0)
  assert.equal(limited.calls.length, 3)
  assertBalanceUrl(limited.calls)

  const empty = recordingFetch(() => httpResult(200, { code: 0, data: { plans: [] } }))
  const none = await fetchClaimedPlans(CREDENTIAL, empty.fetchImpl)
  assert.equal(none.size, 0)
  assert.equal(empty.calls.length, 1)
})

test('已有成功缓存时，重试耗尽改写成失败退避', async () => {
  await withPool(async (pool) => {
    const added = pool.add(CREDENTIAL, 'probe').entry
    let mode = 'ok'
    const recorded = recordingFetch(() => (mode === 'ok' ? healthy() : httpResult(429, { code: 429 })))
    const routes = makeManageRoutes({
      pool,
      fetchBalance: (credential) => fetchBalance(credential, recorded.fetchImpl),
      settings: {},
      log() {},
    })
    const first = await call(routes, '/api/zcode-start-plan/balance', `/api/zcode-start-plan/balance?id=${added.id}`)
    assert.equal(first.body.balance.remaining, 8_000_000)

    mode = 'limit'
    const second = await call(routes, '/api/zcode-start-plan/balance', `/api/zcode-start-plan/balance?id=${added.id}`)
    assert.equal(second.body.balance, null)
    assert.equal(JSON.stringify(second.body).includes('"remaining":0'), false)

    const routing = await call(routes, '/api/zcode-start-plan/routing', '/api/zcode-start-plan/routing')
    const quota = routing.body.accounts[0].quota
    assert.equal(quota.source, 'failed')
    assert.equal(quota.available, null)
    assert.equal(quota.usable, null)
    assert.equal(recorded.calls.length, 4, '成功 1 次 + 失败 3 次，路由不再补打')
    assert.equal(JSON.stringify(routing.body).includes('jwt-probe'), false)
  })
})

test('冷缓存的 /routing 用账号凭据刷新，失败后退避，响应不含凭据', async () => {
  await withPool(async (pool) => {
    pool.add(CREDENTIAL, 'probe')
    const recorded = recordingFetch(() => httpResult(429, { code: 429 }))
    let seenJwt
    const routes = makeManageRoutes({
      pool,
      fetchBalance: (credential) => {
        seenJwt = credential?.zcode_jwt ?? null
        return fetchBalance(credential, recorded.fetchImpl)
      },
      settings: {},
      log() {},
    })
    let routing = await call(routes, '/api/zcode-start-plan/routing', '/api/zcode-start-plan/routing')
    assert.equal(routing.body.accounts[0].quota.source, 'pending')
    const deadline = Date.now() + 12_000
    while (routing.body.accounts[0].quota.source !== 'failed' && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 50))
      routing = await call(routes, '/api/zcode-start-plan/routing', '/api/zcode-start-plan/routing')
    }
    const quota = routing.body.accounts[0].quota
    assert.equal(quota.source, 'failed')
    assert.equal(quota.available, null)
    assert.equal(seenJwt, CREDENTIAL.zcode_jwt)
    assert.equal(recorded.calls.length, 3, '失败退避窗口内不再打上游')
    assertBalanceUrl(recorded.calls)
    assert.equal(JSON.stringify(routing.body).includes('jwt-probe'), false)
    assert.equal(JSON.stringify(routing.body).includes('dev-probe'), false)
  })
})
