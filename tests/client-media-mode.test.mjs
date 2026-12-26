import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

const client = readFileSync(new URL('../client.js', import.meta.url), 'utf8')
const readLocale = (name) => JSON.parse(readFileSync(new URL(`../locale/${name}.json`, import.meta.url), 'utf8'))

test('多媒体设置支持五种模式，summary 默认值为无损压缩并提交全局模式', () => {
  assert.match(client, /const MEDIA_MODES = \['original', 'official', 'lossless', 'lossy', 'ask'\]/)
  assert.match(client, /data\?\.mediaMode\) \? data\.mediaMode : 'lossless'/)
  assert.match(client, /act\('\/media-mode', \{ mode: event\?\.target\?\.value \}\)/)
})

test('选择器与账号用量共用右侧插槽，排序在其左侧', () => {
  assert.match(client, /name: ROUTE_SLOT,\s+id: 'zcode-start-plan-media-draft',\s+order: 9/)
  assert.match(client, /id: 'zcode-start-plan-route',\s+order: 10/)
  assert.ok(!client.includes('media-pending'))
})

test('中英文 locale 都包含处理方式选项', () => {
  for (const lang of ['zh', 'en']) {
    const locale = readLocale(lang)
    for (const key of ['mediaMode', 'mediaOriginal', 'mediaOfficial', 'mediaLossless', 'mediaLossy', 'mediaAsk', 'mediaChoose', 'mediaRetry']) {
      assert.equal(typeof locale[key], 'string', `${lang}.${key}`)
    }
  }
})

test('图片草稿锁覆盖首次选择、改选和重试，不覆盖宿主已有锁，发送成功不会撤销选择', async () => {
  const store = initial => {
    const listeners = new Set()
    let value = initial
    return {
      getSnapshot: () => value,
      subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn) },
      set(next) { value = next; for (const fn of listeners) fn() },
    }
  }
  const block = store(undefined)
  const shell = { state: store({ attachmentIds: [], phase: 'plain' }) }
  const directory = { store: store({ current: { provider: 'zcode-start-plan' } }) }
  const conversation = {
    blocks: { storeFor: () => block, set: (_, next) => block.set(next) },
    resolveDraftAttachments: ids => ids.map(id => ({ id, kind: id === 'file' ? 'file' : 'image' })),
  }
  const posts = []
  let fail = true
  const api = async (path, body) => {
    if (path === '/media-mode') return { mode: 'ask' }
    posts.push(body)
    if (fail && body.mode !== 'cancel') throw Error('unavailable')
    return { ok: true }
  }
  const listeners = new Set()
  const source = client.slice(client.indexOf('function bindMediaDraft'), client.indexOf('function MediaDraftControl'))
  const bind = new Function('api', 'mediaModeListeners', 'MEDIA_MODES', 'PROVIDER_PREFIX', 'mediaLabel',
    source + '\nreturn bindMediaDraft')(api, listeners, ['ask', 'lossless'], 'zcode-start-plan', key => key)
  let view
  const stop = bind({ sessionId: 'a', shell, conversation, directory }, value => { view = value })
  const update = (attachmentIds, phase = 'plain') => shell.state.set({ attachmentIds, phase })
  try {
    await Promise.resolve()
    update(['file'])
    assert.equal(view, null)
    const other = { reason: 'other' }
    block.set(other)
    update(['a'])
    assert.equal(block.getSnapshot(), other)
    block.set(undefined)
    assert.ok(block.getSnapshot())
    await view.choose('lossy')
    assert.ok(view.failed)
    assert.ok(block.getSnapshot())
    fail = false
    const job = view.choose('original')
    assert.ok(block.getSnapshot())
    await job
    assert.equal(block.getSnapshot(), undefined)
    update(['a', 'b'])
    assert.equal(view.mode, 'original')
    await view.choose('lossy')
    assert.equal(view.mode, 'lossy')
    update(['a', 'b'], 'sending')
    update([])
    assert.equal(posts.at(-1).mode, 'lossy')
    assert.equal(view, null)
    update(['c'])
    assert.ok(block.getSnapshot())
    await view.choose('official')
    update([])
    assert.equal(posts.at(-1).mode, 'cancel')
    update(['d'])
    for (const listener of listeners) listener('lossless')
    assert.equal(block.getSnapshot(), undefined)
    assert.equal(view, null)
  } finally { stop() }
  assert.equal(listeners.size, 0)
})
