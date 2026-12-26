import test from 'node:test'
import assert from 'node:assert/strict'

import { isJsonContentType, jsonHasContent, makeSseDecoder, parseSseEvent, readContentHead } from '../lib/sse.js'

const streamOf = (chunks) =>
  new ReadableStream({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(new TextEncoder().encode(chunk))
      controller.close()
    },
  })

const sse = (event, data) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`

test('无分隔 SSE 超限取消读取并返回结构化错误', async () => {
  let cancelled = false
  const body = new ReadableStream({
    start(controller) { controller.enqueue(new TextEncoder().encode('data: ' + 'x'.repeat(30))) },
    cancel() { cancelled = true },
  })
  await assert.rejects(readContentHead(body, { maxResponseBytes: 16 }), { code: 'ZCODE_RESPONSE_TOO_LARGE' })
  assert.equal(cancelled, true)
})

test('JSON 按字节限制并取消，等于边界允许多字节分片', async () => {
  const bytes = new TextEncoder().encode('{"content":[{"type":"text","text":"你好"}]}')
  const makeBody = (cancel) => new ReadableStream({
    start(controller) {
      for (const byte of bytes) controller.enqueue(Uint8Array.of(byte))
      if (!cancel) controller.close()
    },
    cancel() { if (cancel) cancel() },
  })
  const ok = await readContentHead(makeBody(), { contentType: 'application/json', maxResponseBytes: bytes.length })
  assert.equal(ok.head[0].data.content[0].text, '你好')
  let cancelled = false
  await assert.rejects(readContentHead(makeBody(() => { cancelled = true }), {
    contentType: 'application/json', maxResponseBytes: bytes.length - 1,
  }), { code: 'ZCODE_RESPONSE_TOO_LARGE' })
  assert.equal(cancelled, true)
})

test('SSE 首部与后续读取共享总字节预算', async () => {
  const first = sse('content_block_delta', { type: 'content_block_delta', delta: { type: 'text_delta', text: '你好' } })
  const tail = sse('message_stop', { type: 'message_stop' })
  const encoder = new TextEncoder()
  let cancelled = false
  const body = new ReadableStream({
    start(controller) {
      for (const byte of encoder.encode(first)) controller.enqueue(Uint8Array.of(byte))
      controller.enqueue(encoder.encode(tail))
    },
    cancel() { cancelled = true },
  })
  const head = await readContentHead(body, { maxResponseBytes: encoder.encode(first + tail).length - 1 })
  assert.equal(head.head[0].data.delta.text, '你好')
  await assert.rejects(head.decoder.read(), { code: 'ZCODE_RESPONSE_TOO_LARGE' })
  assert.equal(cancelled, true)
  const boundary = makeSseDecoder(streamOf([first, tail]), { maxResponseBytes: encoder.encode(first + tail).length })
  assert.equal((await boundary.read()).done, false)
  assert.equal((await boundary.read()).done, false)
  assert.equal((await boundary.read()).done, true)
})

test('parseSseEvent: 多行 data 拼接、注释与 [DONE] 处理', () => {
  assert.deepEqual(parseSseEvent('data: {"a":1}').data, { a: 1 })
  assert.equal(parseSseEvent('data: [DONE]').data, '[DONE]')
  assert.equal(parseSseEvent(': keep-alive'), undefined)
  assert.equal(parseSseEvent('event: ping'), undefined)
  assert.equal(parseSseEvent('data: not-json').unparsed, true)
})

test('content-type 分流：非流式 JSON 不当 SSE 扫', () => {
  assert.equal(isJsonContentType('application/json'), true)
  assert.equal(isJsonContentType('text/event-stream; charset=utf-8'), false)
  assert.equal(isJsonContentType(undefined), false)
})

test('jsonHasContent: 空 content 视为无权益，错误载荷视为有响应', () => {
  assert.equal(jsonHasContent(JSON.stringify({ content: [] })), false)
  assert.equal(jsonHasContent(JSON.stringify({ content: [{ type: 'text', text: '' }] })), false)
  assert.equal(jsonHasContent(JSON.stringify({ content: [{ type: 'text', text: 'hi' }] })), true)
  assert.equal(jsonHasContent(JSON.stringify({ content: [{ type: 'tool_use', id: 'x' }] })), true)
  assert.equal(jsonHasContent(JSON.stringify({ type: 'error', error: { message: 'x' } })), true)
  /** 注意：`usage.server_tool_use` 不应被误判成有内容的工具调用。 */
  assert.equal(jsonHasContent(JSON.stringify({ content: [], usage: { server_tool_use: {} } })), false)
})

test('readContentHead: 零内容 SSE 流判为无权益', async () => {
  const body = streamOf([
    sse('message_start', { type: 'message_start', message: { model: 'GLM-5.3-Flash', usage: { input_tokens: 3 } } }),
    sse('message_stop', { type: 'message_stop' }),
  ])
  const head = await readContentHead(body, { contentType: 'text/event-stream' })
  assert.equal(head.hasContent, false)
  assert.equal(head.head.length, 2)
})

test('readContentHead: 见到首个内容帧即返回，并把解码器交给调用方继续读', async () => {
  const body = streamOf([
    sse('message_start', { type: 'message_start', message: {} }),
    sse('content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'text', text: 'Hel' } }),
    sse('content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'lo' } }),
    sse('message_stop', { type: 'message_stop' }),
  ])
  const head = await readContentHead(body, { contentType: 'text/event-stream' })
  assert.equal(head.hasContent, true)
  assert.equal(head.head.length, 2)

  const rest = []
  for (;;) {
    const next = await head.decoder.read()
    if (next.done === true) break
    rest.push(next.value.data.type)
  }
  assert.deepEqual(rest, ['content_block_delta', 'message_stop'])
})

test('makeSseDecoder: 跨 chunk 切分的事件仍能拼回来', async () => {
  const body = streamOf(['event: content_block_delta\ndata: {"type":"content', '_block_delta"}\n\n'])
  const decoder = makeSseDecoder(body)
  const first = await decoder.read()
  assert.equal(first.done, false)
  assert.equal(first.value.data.type, 'content_block_delta')
  const second = await decoder.read()
  assert.equal(second.done, true)
})

test('readContentHead: 非流式 JSON 走结构判定', async () => {
  const body = streamOf([JSON.stringify({ content: [{ type: 'text', text: 'ok' }] })])
  const head = await readContentHead(body, { contentType: 'application/json' })
  assert.equal(head.hasContent, true)
  assert.equal(head.jsonMode, true)
  assert.equal(head.head[0].data.content[0].text, 'ok')
})

test('底层 cancel 永不结算时，JSON 和 SSE 仍按首内容预算返回并释放锁', { timeout: 1500 }, async () => {
  for (const contentType of ['application/json', 'text/event-stream']) {
    const body = new ReadableStream({ cancel: () => new Promise(() => {}) })
    const result = await readContentHead(body, { contentType, headTimeoutMs: 10 })
    assert.equal(result.timeoutError.code, 'ZCODE_HEAD_TIMEOUT')
    assert.equal(body.locked, false)
  }
})

test('首内容交接后流内静默超时也取消上游并释放锁', { timeout: 1500 }, async () => {
  let cancelled = false
  const body = new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(sse('content_block_delta', {
        type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: '开始' },
      })))
    },
    cancel() { cancelled = true; return new Promise(() => {}) },
  })
  const head = await readContentHead(body, { timeoutMs: 10, headTimeoutMs: 500 })
  assert.equal(head.hasContent, true)
  await assert.rejects(head.decoder.read(), { phase: 'body', timeoutMs: 10 })
  assert.equal(cancelled, true)
  assert.equal(body.locked, false)
  assert.equal((await head.decoder.read()).done, true)
})
