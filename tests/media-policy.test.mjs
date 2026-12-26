import test from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { createMediaPolicy, projectOfficial } from '../lib/media-policy.js'
import { createMediaPrompts } from '../lib/media-settings.js'
import { buildUpstreamBody } from '../lib/anthropic-body.js'
import { toGenerateOptions as fromOpenAI } from '../lib/openai-gateway.js'
import { toGenerateOptions as fromAnthropic } from '../lib/local-endpoint.js'

const sharp = createRequire(import.meta.url)('sharp')
const png = await sharp({ create: { width: 240, height: 320, channels: 4, background: '#ff000080' } }).png({ compressionLevel: 0 }).toBuffer()
const image = { type: 'image', source: { type: 'base64', media_type: 'image/png', data: png.toString('base64') } }
const req = { options: { sessionId: 'one' } }
const message = () => ({ role: 'user', content: [structuredClone(image)] })

test('两个 HTTP 入口与宿主附件经同一个默认无损策略，不改原始图片', async () => {
  const options = [
    fromOpenAI({ messages: [{ role: 'user', content: [{ type: 'image_url', image_url: { url: 'data:image/png;base64,' + image.source.data } }] }] }),
    fromAnthropic({ messages: [message()] }),
    { messages: [{ role: 'user', content: [{ type: 'image', attachment: { attachmentId: 'a', mediaType: 'image/png' } }] }] },
  ]
  const policy = createMediaPolicy()
  for (const input of options) {
    const original = structuredClone(input)
    const body = buildUpstreamBody({ options: { ...input, model: 'GLM-5.4' }, supportsImages: true,
      resolvedImages: new Map([['a', { data: png, ref: { mediaType: 'image/png' } }]]) })
    await policy(body, req)
    const out = Buffer.from(body.messages[0].content.at(-1).source.data, 'base64')
    assert.ok(out.length < png.length)
    assert.deepEqual(await sharp(out).raw().toBuffer(), await sharp(png).raw().toBuffer())
    assert.deepEqual(input, original)
  }
})

test('每次询问只处理新增图，工具续轮复用单次选择，API 自动采用官方策略', async () => {
  const prompts = createMediaPrompts()
  const policy = createMediaPolicy({ prompts, getMode: () => 'ask' })
  const body = { messages: [message()] }
  const job = policy(body, req)
  const pending = prompts.pending()
  assert.equal(pending.bytes, png.length)
  prompts.choose(pending.id, 'lossy')
  await job
  assert.equal(body.messages[0].content[0].source.media_type, 'image/webp')
  const next = { messages: [message(), { role: 'assistant', content: [] }, { role: 'user', content: [{ type: 'tool_result' }] }] }
  await policy(next, req)
  assert.equal(next.messages[0].content[0].source.media_type, 'image/webp')
  assert.equal(prompts.pending(), null)
  const modes = []
  const apiPolicy = createMediaPolicy({ prompts, getMode: () => 'ask', encode: async (source, mode) => {
    modes.push(mode)
    return source
  } })
  await apiPolicy({ messages: [message()] }, { ...req, mediaHttp: true })
  assert.deepEqual(modes, ['official'])
  assert.equal(prompts.pending(), null)
  await policy({ messages: [{ role: 'user', content: [{ type: 'text', text: 'ok' }] }] }, req)
})

test('官方预算按编码后大小，保护当前图片并优先保留较新历史', () => {
  const items = [0, 1, 2].map(index => {
    const content = message().content
    return { content, pos: 0, block: content[0], index }
  })
  const bytes = image.source.data.length + 'data:image/png;base64,'.length
  projectOfficial(items, 2, 2 * bytes)
  assert.deepEqual(items.map(i => i.content[0].type), ['text', 'image', 'image'])
  assert.throws(() => projectOfficial(items, 2, bytes - 1), { code: 'MEDIA_CURRENT_TOO_LARGE' })
})

test('原样模式仍拒绝非法 MIME、padding 与伪装成 URL 的 data', async () => {
  const policy = createMediaPolicy({ getMode: () => 'original' })
  for (const source of [{ ...image.source, media_type: 'image/svg+xml' }, { ...image.source, data: 'AAA' },
    { ...image.source, data: 'x===' }, { type: 'url', url: 'data:image/png;bad' }]) {
    await assert.rejects(policy({ messages: [{ role: 'user', content: [{ type: 'image', source }] }] }, req), { code: 'INVALID_IMAGE_DATA' })
  }
})

test('协议入口拒绝缺失字段的图片，不默认补成 PNG 或静默丢图', () => {
  const body = block => ({ messages: [{ role: 'user', content: [block] }] })
  for (const source of [undefined, { type: 'base64', data: 'AAAA' }, { type: 'url' }]) {
    assert.throws(() => fromAnthropic(body({ type: 'image', source })), { code: 'INVALID_IMAGE_DATA' })
  }
  assert.throws(() => fromOpenAI(body({ type: 'image_url' })), { code: 'INVALID_IMAGE_DATA' })
})

test('DSH 图片后追加五条用户角色提醒仍只询问一次，工具续轮复用选择', async () => {
  const prompts = createMediaPrompts()
  const policy = createMediaPolicy({ prompts, getMode: () => 'ask' })
  const reminder = () => ({ role: 'user', content: [{ type: 'text', text: '<system-reminder>context</system-reminder>' }] })
  const turn = () => [message(), { role: 'assistant', content: [] }, message(), ...Array.from({ length: 5 }, reminder)]
  const body = { messages: turn() }
  const pending = policy(body, req)
  assert.equal(prompts.pending()?.count, 1)
  prompts.choose(prompts.pending().id, 'lossy')
  await pending
  assert.equal(body.messages[0].content[0].source.media_type, 'image/png')
  assert.equal(body.messages[2].content[0].source.media_type, 'image/webp')
  const next = { messages: [...turn(), { role: 'assistant', content: [] },
    { role: 'user', content: [{ type: 'tool_result' }] }, reminder()] }
  await policy(next, req)
  assert.equal(prompts.pending(), null)
  assert.equal(next.messages[2].content[0].source.media_type, 'image/webp')
})
