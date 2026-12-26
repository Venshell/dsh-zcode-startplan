import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { makeManageRoutes } from '../lib/manage-routes.js'
import { DEFAULT_MEDIA_MODE, createMediaChoices } from '../lib/media-settings.js'

test('多媒体设置及询问都受管理入口保护，单次选择不修改偏好', async t => {
  const mediaChoices = createMediaChoices()
  const settings = { mediaMode: DEFAULT_MEDIA_MODE }
  assert.equal(settings.mediaMode, 'lossless')
  const routes = makeManageRoutes({ pool: {}, settings, mediaChoices, setMediaMode(mode) {
    settings.mediaMode = mode
    return true
  } })
  const server = createServer((req, res) => routes.find(r => r.path === req.url).handler(req, res))
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => { mediaChoices.clear(); server.close() })
  const send = async (name, data) => {
    const res = await fetch('http://127.0.0.1:' + server.address().port + '/api/zcode-start-plan/media-' + name,
      data ? { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(data) } : {})
    return res.json()
  }
  assert.equal((await send('mode', { mode: 'bogus' })).ok, false)
  assert.equal((await send('mode', { mode: 'ask' })).ok, true)
  assert.equal((await send('mode')).mode, 'ask')
  const draft = { id: 'a', sessionId: 'one' }
  assert.equal((await send('choice', { ...draft, mode: 'ask' })).ok, false)
  assert.equal((await send('choice', { ...draft, mode: 'original' })).ok, true)
  assert.equal((await send('choice', { ...draft, mode: 'lossy' })).ok, true)
  assert.equal(mediaChoices.take('two'), undefined)
  assert.equal(mediaChoices.take('one'), 'lossy')
  assert.equal(mediaChoices.take('one'), undefined)
  assert.equal(settings.mediaMode, 'ask')
})

test('草稿选择限量、过期、取消、按会话消费，清理时失效', () => {
  let time = 0
  const q = createMediaChoices({ now: () => time })
  q.save('s', 'first', 'lossy')
  q.save('s', 'second', 'official')
  assert.equal(q.save('other', 'first', 'cancel'), false)
  q.save('s', 'first', 'cancel')
  assert.equal(q.take('s'), 'official')
  for (let i = 0; i < 64; ++i) q.save('s', String(i), 'original')
  assert.throws(() => q.save('s', 'extra', 'original'), { code: 'MEDIA_BUSY' })
  time += 30 * 60_000
  assert.equal(q.take('s'), undefined)
  q.save('s', 'b', 'lossless')
  q.clear()
  assert.equal(q.take('s'), undefined)
})
