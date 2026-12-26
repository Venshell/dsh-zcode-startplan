import test from 'node:test'
import assert from 'node:assert/strict'
import { Readable } from 'node:stream'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { readBody, INFERENCE_BODY_BYTES, MANAGEMENT_BODY_BYTES, RequestBodyBudget } from '../lib/http-body.js'
import { startOpenAiGateway } from '../lib/openai-gateway.js'
import { startLocalEndpoint } from '../lib/local-endpoint.js'
import { makeManageRoutes } from '../lib/manage-routes.js'

test('请求体按实际字节计数，跨分片等于上限时保留完整 UTF-8', async () => {
  const bytes = Buffer.from('中')
  const split = () => Readable.from([bytes.subarray(0, 1), bytes.subarray(1)])
  assert.equal(await readBody(split(), 3), '中')
  await assert.rejects(readBody(split(), 2), { code: 'BODY_TOO_LARGE' })
})

test('共享预算先预占声明长度并保持至 lease 释放；预算满返回 503 标记', async () => {
  const budget = new RequestBodyBudget(4)
  const req = () => {
    const stream = Readable.from([Buffer.from('abc')])
    stream.headers = { 'content-length': '3' }
    return stream
  }
  const lease = await readBody(req(), 8, budget)
  assert.equal(lease.body, 'abc')
  assert.equal(budget.used, 3)
  await assert.rejects(readBody(Object.assign(Readable.from([]), { headers: { 'content-length': '2' } }), 8, budget), { code: 'BODY_BUDGET_FULL' })
  lease.release()
  assert.equal(budget.used, 0)
})

test('三个入口超限均返回协议内 413，不能进入业务调用', async (t) => {
  let calls = 0
  const token = 'sk-' + 'ab'.repeat(24)
  const opts = {
    port: 0, token, models: async () => [],
    findDistributionKey: () => ({ token, enabled: true, usage: {} }),
    planClient: { call: async () => { calls++ } },
  }
  const gateway = await startOpenAiGateway(opts)
  t.after(() => gateway.close())
  const endpoint = await startLocalEndpoint(opts)
  t.after(() => endpoint.close())
  const route = makeManageRoutes({ pool: {} }).find(r => r.path.endsWith('/unified-list'))
  const server = createServer(route.handler)
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => new Promise(resolve => server.close(resolve)))
  const large = Buffer.alloc(INFERENCE_BODY_BYTES + 1, 32)
  for (const [url, body] of [
    [gateway.baseUrl + '/chat/completions', large],
    [endpoint.baseUrl + '/v1/messages', large],
    [`http://127.0.0.1:${server.address().port}${route.path}`, large.subarray(0, MANAGEMENT_BODY_BYTES + 1)],
  ]) {
    const res = await fetch(url, { method: 'POST', headers: { authorization: 'Bearer ' + token }, body })
    assert.equal(res.status, 413, url)
    const { error } = await res.json()
    assert.match(error.message ?? error, /字节上限/)
  }
  assert.equal(calls, 0)
})

test('分块请求增量预占，容量不足或断开均归还本请求占用', async () => {
  const budget = new RequestBodyBudget(6)
  assert.equal(budget.reserve(2), true)
  const stream = Readable.from([Buffer.alloc(3), Buffer.alloc(2)])
  await assert.rejects(readBody(stream, 9, budget), { code: 'BODY_BUDGET_FULL' })
  assert.equal(budget.used, 2)
  const pending = new Readable({ read() {} })
  pending.headers = { 'content-length': '4' }
  const lease = readBody(pending, 9, budget)
  assert.equal(budget.used, 6)
  pending.emit('aborted')
  pending.destroy()
  await assert.rejects(lease, { code: 'REQUEST_ABORTED' })
  assert.equal(budget.used, 2)
})
