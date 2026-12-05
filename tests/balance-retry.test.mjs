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
  ]
  await Promise.all(cases.map(async (item) => {
    const recorded = recordingFetch(item.respond)
    const balance = await fetchBalance(CREDENTIAL, recorded.fetchImpl)
    assert.equal(balance, undefined, item.name)
    assert.equal(recorded.calls.length, 3, item.name)
    assertBalanceUrl(recorded.calls)
    const gaps = recorded.calls.slice(1).map((call, index) => call.at - recorded.calls[index].at)
    assert.ok(gaps[0] >= 1_400 && gaps[0] < 4_000, `${item.name} 第一次间隔 ${gaps[0]}`)
    assert.ok(gaps[1] >= 2_800 && gaps[1] < 6_000, `${item.name} 第二次间隔 ${gaps[1]}`)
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
    assert.equal(recorded.calls.length, 3, '后台刷新没有凭据，不应再打余额接口')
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
