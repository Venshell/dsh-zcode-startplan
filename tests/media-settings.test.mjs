import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { makeManageRoutes } from '../lib/manage-routes.js'
import { DEFAULT_MEDIA_MODE, createMediaPrompts } from '../lib/media-settings.js'

test('多媒体设置及询问都受管理入口保护，单次选择不修改偏好', async t => {
  const mediaPrompts = createMediaPrompts()
  const settings = { mediaMode: DEFAULT_MEDIA_MODE }
  assert.equal(settings.mediaMode, 'lossless')
  const routes = makeManageRoutes({ pool: {}, settings, mediaPrompts, setMediaMode(mode) {
    settings.mediaMode = mode
    return true
  } })
  const server = createServer((req, res) => routes.find(r => r.path === req.url).handler(req, res))
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => { mediaPrompts.cancelAll(); server.close() })
  const send = async (name, data) => {
    const res = await fetch('http://127.0.0.1:' + server.address().port + '/api/zcode-start-plan/media-' + name,
      data ? { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(data) } : {})
    return res.json()
  }
  assert.equal((await send('mode', { mode: 'bogus' })).ok, false)
  assert.equal((await send('mode', { mode: 'ask' })).ok, true)
  const result = mediaPrompts.ask(1, 28)
  const { pending, mode } = await send('pending')
  assert.equal(mode, 'ask')
  assert.deepEqual(Object.keys(pending).sort(), ['bytes', 'count', 'id'])
  assert.equal((await send('choice', { id: pending.id, mode: 'original' })).ok, true)
  assert.equal(await result, 'original')
  assert.equal(settings.mediaMode, 'ask')
  assert.equal((await send('choice', { id: pending.id, mode: 'lossy' })).ok, false)
  assert.equal((await send('pending')).pending, null)
})

test('询问队列有界，取消、超时、卸载均释放等待', async () => {
  const q = createMediaPrompts({ timeoutMs: 50 })
  const ctrl = new AbortController()
  const jobs = Array.from({ length: 8 }, () => q.ask(1, 1, ctrl.signal))
  await assert.rejects(q.ask(1, 1), { code: 'MEDIA_BUSY' })
  ctrl.abort()
  for (const job of jobs) await assert.rejects(job, { code: 'ABORTED' })
  const job = q.ask(1, 1)
  q.cancelAll()
  await assert.rejects(job, { code: 'ABORTED' })
  await assert.rejects(q.ask(1, 1), { code: 'MEDIA_CHOICE_TIMEOUT' })
  assert.equal(q.pending(), null)
})
