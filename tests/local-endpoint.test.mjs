/**
 * 本地 Anthropic 兼容端点（`lib/local-endpoint.js`）的请求体逆向映射。
 *
 * 这个端点是给 `dsh-llm-pi-ai` 回落路线用的：客户端发来的 body 已经是
 * Anthropic Messages 形态，`toGenerateOptions` 翻回 DSH 词汇，再由
 * `buildUpstreamBody` 统一注入身份块 / 日期块后发上游。
 *
 * ⚠ 这里与 `openai-gateway.js` 的**同名**函数不是同一份实现：
 * 那份读 OpenAI 的 `reasoning_effort`，这份读 Anthropic 的 `output_config.effort`。
 * 两处都必须补，只补一处会出现「一个客户端能切档、另一个切档无效」。
 */

import test from 'node:test'
import { buildUpstreamBody } from '../lib/anthropic-body.js'
import assert from 'node:assert/strict'

import { toGenerateOptions, resolveEndpointToken, startLocalEndpoint } from '../lib/local-endpoint.js'
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

test('HTTP 端点校验 head 与 decoder 的终止状态', async () => {
  const ev = (type, fields = {}) => ({ event: type, data: { type, ...fields } })
  const message = { type: 'message', role: 'assistant', content: [{ type: 'text', text: 'ok' }], stop_reason: 'end_turn', usage: { input_tokens: 1, output_tokens: 1 } }
  const delta = ev('message_delta', { delta: { stop_reason: 'end_turn' } })
  const error = ev('error', { error: { type: 'api_error', message: 'failed' } })
  let result
  const endpoint = await startLocalEndpoint({
    port: 0, token: 'test-token', models: async () => [],
    planClient: { call: async () => {
      let index = 0
      return { head: result.head, decoder: { async read() {
        return index < result.tail.length ? { value: result.tail[index++] } : { done: true }
      } } }
    } },
  })
  try {
    for (const scenario of [
      { head: [delta], tail: [], ok: false },
      { head: [], tail: [delta], ok: false },
      { head: [error], tail: [], ok: false },
      { head: [], tail: [error], ok: false },
      { head: [delta], tail: [ev('message_stop')], ok: true },
      { head: [ev('message', message)], tail: [], ok: true, full: true },
      { head: [], tail: [ev('message', message)], ok: true, full: true },
    ]) {
      result = scenario
      for (const stream of [false, true]) {
        const response = await fetch(`${endpoint.baseUrl}/v1/messages`, {
          method: 'POST', headers: { 'x-api-key': 'test-token', 'content-type': 'application/json' },
          body: JSON.stringify({ model: 'test', messages: [{ role: 'user', content: 'hi' }], stream }),
        })
        const body = await response.text()
        assert.equal(response.status, stream || scenario.ok ? 200 : 502)
        if (stream) {
          assert.equal((body.match(/event: error\n/g) ?? []).length, scenario.ok ? 0 : 1)
          assert.equal(body.includes('event: message_stop'), scenario.ok)
        } else if (scenario.full) assert.deepEqual(JSON.parse(body), message)
      }
    }
  } finally {
    await endpoint.close()
  }
})

test('HTTP 调用传媒体覆盖标记；仅 expose 错误保真返回', async () => {
  let received
  const endpoint = await startLocalEndpoint({
    port: 0, token: 'test-token', models: async () => [],
    planClient: { call: async (args) => { received = args; throw Object.assign(new Error('明确失败'), { status: 422, code: 'MEDIA_NEEDS_CHOICE', expose: true }) } },
  })
  try {
    const response = await fetch(`${endpoint.baseUrl}/v1/messages`, {
      method: 'POST', headers: { 'x-api-key': 'test-token', 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'test', media_mode: 'ask', messages: [{ role: 'user', content: 'hi' }] }),
    })
    assert.equal(received.mediaModeOverride, 'ask')
    assert.equal(received.mediaHttp, true)
    assert.equal(response.status, 422)
    assert.deepEqual((await response.json()).error, { type: 'MEDIA_NEEDS_CHOICE', message: '明确失败' })
  } finally { await endpoint.close() }
})

test('端点令牌持久化、重启复用与环境变量覆盖', () => {
  const dir = mkdtempSync(join(tmpdir(), 'zcode-token-'))
  try {
    const token = resolveEndpointToken(dir, {})
    assert.ok(token.length >= 16)
    assert.equal(readFileSync(join(dir, 'endpoint-token.txt'), 'utf8'), token)
    assert.equal(resolveEndpointToken(dir, {}), token)
    assert.equal(resolveEndpointToken(dir, { ZCODE_START_PLAN_TOKEN: '  external-token  ' }), 'external-token')
    assert.equal(resolveEndpointToken(dir, {}), token)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('不可写目录与无效令牌文件显式报错且不泄露令牌', () => {
  const dir = mkdtempSync(join(tmpdir(), 'zcode-token-'))
  try {
    const file = join(dir, 'file')
    writeFileSync(file, 'content')
    assert.throws(() => resolveEndpointToken(file, {}), /令牌持久化失败/)
    const tokenFile = join(dir, 'endpoint-token.txt')
    writeFileSync(tokenFile, 'secret')
    assert.throws(() => resolveEndpointToken(dir, {}), (error) =>
      /令牌持久化失败/.test(error.message) && !error.message.includes('secret'))
    assert.equal(readFileSync(tokenFile, 'utf8'), 'secret')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

const user = (text) => [{ role: 'user', content: text }]

test('toGenerateOptions: output_config.effort → reasoningEffort（七档，含空白归一）', () => {
  /**
   * 1.0.8：`buildUpstreamBody` 把 `reasoningEffort` 映射成 `output_config.effort`。
   * 这条逆映射必须对称存在，否则走本地端点的客户端切档无效 —— 而它们的
   * 请求里本来就带着 `output_config.effort`（Anthropic 形态），白丢一次。
   */
  for (const level of ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']) {
    const options = toGenerateOptions({ model: 'GLM-5.4', output_config: { effort: level }, messages: user('hi') })
    assert.equal(options.reasoningEffort, level)
  }
  assert.equal(
    toGenerateOptions({ output_config: { effort: '  max  ' }, messages: user('hi') }).reasoningEffort,
    'max',
  )
})

test('toGenerateOptions: 缺省 / 脏值的 effort 不透传（不猜档位）', () => {
  /** 拿不到合法档位就让上游用自己的默认；尤其别把对象 / 数字塞进 wire。 */
  for (const body of [
    { messages: user('hi') },
    { output_config: {}, messages: user('hi') },
    { output_config: { effort: '' }, messages: user('hi') },
    { output_config: { effort: '   ' }, messages: user('hi') },
    { output_config: { effort: 42 }, messages: user('hi') },
    { output_config: { effort: null }, messages: user('hi') },
    { output_config: null, messages: user('hi') },
    { output_config: 'max', messages: user('hi') },
  ]) {
    assert.equal('reasoningEffort' in toGenerateOptions(body), false, JSON.stringify(body))
  }
})

test('toGenerateOptions: effort 不影响其余字段的映射（system / messages / tools / temperature）', () => {
  const options = toGenerateOptions({
    model: 'GLM-5.4',
    system: '你是助手',
    output_config: { effort: 'high' },
    temperature: 0.3,
    messages: user('hi'),
    tools: [{ name: 'read', description: 'read a file', input_schema: { type: 'object' } }],
  })
  assert.equal(options.model, 'GLM-5.4')
  assert.equal(options.reasoningEffort, 'high')
  assert.deepEqual(options.system, [{ type: 'text', text: '你是助手' }])
  assert.equal(options.temperature, 0.3)
  assert.equal(options.tools.length, 1)
  assert.equal(options.tools[0].name, 'read')
  assert.deepEqual(options.messages, [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }])
})

test('本地端点混合图片经最终请求体转换保留顺序和 source', () => {
  const content = [
    { type: 'text', text: '看图' },
    { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAAA' } },
    { type: 'image', source: { type: 'url', url: 'https://example.org/image.png' } },
  ]
  const options = toGenerateOptions({ model: 'GLM-5.4', messages: [{ role: 'user', content }] })
  const body = buildUpstreamBody({ options, supportsImages: true })
  assert.deepEqual(body.messages.at(-1).content.slice(-3), content)
})

test('非流式工具调用保留分片参数和内联参数，拒绝损坏的 JSON', async (t) => {
  let fragments
  const endpoint = await startLocalEndpoint({
    port: 0, token: 'local-test',
    planClient: { call: async () => ({
      head: [
        { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'a', name: 'read', input: {} } },
        ...fragments.map(partial_json => ({ type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json } })),
        { type: 'content_block_stop', index: 0 },
        { type: 'content_block_start', index: 1, content_block: { type: 'tool_use', id: 'b', name: 'read', input: { path: 'b' } } },
        { type: 'content_block_stop', index: 1 },
        { type: 'message_delta', delta: { stop_reason: 'tool_use' } },
        { type: 'message_stop' },
      ].map(data => ({ data })),
    }) },
  })
  t.after(() => endpoint.close())
  const request = () => fetch(endpoint.baseUrl + '/v1/messages', {
    method: 'POST', headers: { 'x-api-key': 'local-test' },
    body: JSON.stringify({ model: 'GLM-5.4', messages: [{ role: 'user', content: 'hi' }] }),
  })
  fragments = ['{"path":', '"a"}']
  const res = await request()
  assert.equal(res.status, 200)
  assert.deepEqual((await res.json()).content.map(block => block.input), [{ path: 'a' }, { path: 'b' }])
  fragments = ['{"path":']
  const invalid = await request()
  assert.equal(invalid.status, 502)
  assert.equal((await invalid.json()).type, 'error')
})
