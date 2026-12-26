import test from 'node:test'
import assert from 'node:assert/strict'
import { PassThrough } from 'node:stream'
import { once } from 'node:events'
import { startLocalEndpoint } from '../lib/local-endpoint.js'
import { startOpenAiGateway } from '../lib/openai-gateway.js'
import { writeFrame } from '../lib/http-stream.js'

test('慢读者在 drain 前阻塞生产，排空后恢复并释放监听器', async () => {
  const res = new PassThrough({ highWaterMark: 1 })
  let ready = false
  const pending = writeFrame(res, 'frame').then(value => { ready = value })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(ready, false)
  assert.equal(res.read().toString(), 'frame')
  await pending
  assert.equal(ready, true)
  assert.equal(res.listenerCount('drain'), 0)
  res.destroy()
})

test('等待 drain 时断开或超时都会停止写入', async () => {
  for (const disconnect of [true, false]) {
    const res = new PassThrough({ highWaterMark: 1 })
    const pending = writeFrame(res, 'frame', disconnect ? 30000 : 5)
    if (disconnect) res.destroy()
    assert.equal(await pending, false)
    assert.ok(res.destroyed)
    assert.equal(res.listenerCount('drain'), 0)
  }
})

for (const start of [startLocalEndpoint, startOpenAiGateway]) {
  test(start.name + ' 慢客户端断开后取消上游，未读完整个 decoder', { timeout: 10000 }, async (t) => {
    const token = 'sk-' + 'ab'.repeat(24)
    const model = 'GLM-5.4'
    const text = 'x'.repeat(128 * 1024)
    let reads = 0
    let aborted
    const endpoint = await start({
      port: 0, token, models: async () => [{ id: model }],
      findDistributionKey: () => ({ token, enabled: true, usage: {} }),
      planClient: { call: async ({ signal }) => {
        aborted = once(signal, 'abort')
        return {
          head: [{ data: { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } } }],
          decoder: { async read() {
            if (++reads > 512) return { done: true }
            return { value: { data: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } } } }
          } },
        }
      } },
    })
    t.after(() => endpoint.close())
    const res = await fetch(endpoint.baseUrl + (start === startLocalEndpoint ? '/v1/messages' : '/chat/completions'), {
      method: 'POST', headers: { authorization: 'Bearer ' + token, connection: 'close' },
      body: JSON.stringify({ model, messages: [{ role: 'user', content: 'hi' }], stream: true }),
    })
    assert.equal(res.status, 200)
    await res.body.cancel()
    await aborted
    assert.ok(reads > 0 && reads < 512, String(reads))
  })
}
