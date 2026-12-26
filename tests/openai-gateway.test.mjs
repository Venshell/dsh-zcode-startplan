/**
 * 本地 OpenAI 兼容端点（`lib/openai-gateway.js`）的纯函数契约。
 *
 * 覆盖的都是**参考实现用真机流量换来的坑**，每一条都对应一个真实故障：
 *
 * | 用例 | 对应故障 |
 * |---|---|
 * | `null` 的 content/reasoning 不崩 | 真实 SSE 里两者永远一侧为 null ⇒ 首帧 `Cannot read properties of null` |
 * | 空 `function.name` 不覆盖已有名字 | 后续分片带空串 → `unknown tool ""` |
 * | 孤儿 tool 结果被剔除 | 坏历史每轮原样重放 ⇒ 会话永久 400 |
 * | 同 id 有可用调用时结果**保留** | 只看 dropped 会把好调用的回执误删 ⇒ 孤儿 tool-call |
 * | 空 assistant 整条剔除 | 变 wire 上的开头发言 ⇒ 上游 `model_param_invalid` |
 * | `{status:200}` 的门禁 | 业务失败被读成成功 |
 */

import test from 'node:test'
import assert from 'node:assert/strict'

import {
  collectChatCompletion,
  contentToText,
  toGenerateOptions,
  toOpenAiSse,
} from '../lib/openai-gateway.js'

/** 把异步生成器收成数组。 */
async function drain(iter) {
  const out = []
  for await (const item of iter) out.push(item)
  return out
}

/** SSE 行 → 解析后的 JSON 对象数组（跳过 [DONE]）。 */
function parseSse(lines) {
  return lines
    .map((line) => line.replace(/^data: /, '').replace(/\n\n$/, ''))
    .filter((payload) => payload !== '[DONE]')
    .map((payload) => JSON.parse(payload))
}

// ── 请求侧 ─────────────────────────────────────────────────────────────────

test('toGenerateOptions: system/user/assistant 基本映射', () => {
  const options = toGenerateOptions({
    model: 'GLM-5.3',
    messages: [
      { role: 'system', content: '你是助手' },
      { role: 'user', content: '你好' },
      { role: 'assistant', content: '你好呀' },
      { role: 'user', content: '继续' },
    ],
    max_tokens: 1024,
    temperature: 0.3,
  })
  assert.equal(options.maxTokens, 1024)
  assert.equal(options.temperature, 0.3)
  /**
   * system 消息折叠进 `options.system`（issue #6 第六节顺带修复）：
   * `buildUpstreamBody` 只认 `options.system`，消息里的 `role:'system'`
   * 会被它整体过滤 —— 不折叠 = OpenAI 客户端的 system prompt 静默丢失。
   */
  assert.equal(options.system, '你是助手')
  assert.equal(options.messages.some((m) => m.role === 'system'), false, 'system 消息不再留在消息列表里')
  assert.deepEqual(options.messages[0], { role: 'user', content: [{ type: 'text', text: '你好' }] })
  assert.deepEqual(options.messages[1], { role: 'assistant', content: [{ type: 'text', text: '你好呀' }] })
})

test('toGenerateOptions: 多条 system 按序折叠成一段；developer 同等对待', () => {
  const options = toGenerateOptions({
    messages: [
      { role: 'system', content: '第一段' },
      { role: 'developer', content: '第二段' },
      { role: 'user', content: 'hi' },
    ],
  })
  assert.equal(options.system, '第一段\n\n第二段')
  assert.equal(options.messages.length, 1)
})

test('toGenerateOptions: reasoning_effort → reasoningEffort（OpenAI 协议侧的档位）', () => {
  /**
   * 1.0.8：`buildUpstreamBody` 现在把 `reasoningEffort` 映射成 `output_config.effort`。
   * OpenAI 协议侧对应字段是 `reasoning_effort`，必须有对称的转换 ——
   * 否则 Orion/Chatbox 这类客户端设了档位，请求里却一个 effort 都没有。
   */
  for (const level of ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']) {
    const options = toGenerateOptions({
      model: 'GLM-5.4',
      reasoning_effort: level,
      messages: [{ role: 'user', content: 'hi' }],
    })
    assert.equal(options.reasoningEffort, level)
  }
  /** 空白归一。 */
  assert.equal(
    toGenerateOptions({ reasoning_effort: '  max ', messages: [{ role: 'user', content: 'hi' }] }).reasoningEffort,
    'max',
  )
  /** 缺省 / 脏值 → 不带该字段（不猜档位，让上游用默认）。 */
  for (const body of [
    { messages: [{ role: 'user', content: 'hi' }] },
    { reasoning_effort: '', messages: [{ role: 'user', content: 'hi' }] },
    { reasoning_effort: '   ', messages: [{ role: 'user', content: 'hi' }] },
    { reasoning_effort: 42, messages: [{ role: 'user', content: 'hi' }] },
    { reasoning_effort: null, messages: [{ role: 'user', content: 'hi' }] },
  ]) {
    assert.equal('reasoningEffort' in toGenerateOptions(body), false, JSON.stringify(body))
  }
})

test('折叠后的 system 经 buildUpstreamBody 落到上游 system 尾块（身份块之后，issue #7 的 2 块形态）', async () => {
  /**
   * 端到端守卫（issue #6 第六节 + issue #7）：官方身份块是 3012 准入判据，结构性
   * 注入排最前；调用方 system 必须出现在身份块**之后**，而不是被丢掉。
   * issue #7：上游 system 数组硬上限 3 块，插件只发 2 块 —— caller 内容与
   * stable / Environment 合并进尾块，但仍在身份块之后。
   */
  const { buildUpstreamBody } = await import('../lib/anthropic-body.js')
  const options = toGenerateOptions({
    model: 'GLM-5.3-Flash',
    messages: [
      { role: 'system', content: 'CALLER PERSONA' },
      { role: 'user', content: 'hi' },
    ],
  })
  const body = buildUpstreamBody({ options, provider: 'zcode-start-plan' })
  assert.equal(body.system[0].text.startsWith('You are ZCode, an interactive agent'), true, '身份块必须打头')
  assert.equal(body.system.length, 2, 'issue #7：只发 2 块，给第三方 fetch 包装器留余量')
  assert.ok(body.system.at(-1).text.endsWith('CALLER PERSONA'), '调用方 system 并入尾块且仍在最后')
  assert.equal(body.messages.some((m) => m.role === 'system'), false)
})

test('toGenerateOptions: 空 messages / 非法 tool_choice 被拒', () => {
  assert.throws(() => toGenerateOptions({ messages: [] }), /non-empty/)
  assert.throws(() => toGenerateOptions({}), /non-empty/)
  assert.throws(
    () => toGenerateOptions({ messages: [{ role: 'user', content: 'x' }], tool_choice: 'required' }),
    /only tool_choice auto and none/,
  )
})

test('toGenerateOptions: tool_choice none 与 tools 同时出现被拒（DSH 表达不出）', () => {
  assert.throws(
    () => toGenerateOptions({
      messages: [{ role: 'user', content: 'x' }],
      tool_choice: 'none',
      tools: [{ type: 'function', function: { name: 'read', parameters: {} } }],
    }),
    /cannot be represented/,
  )
})

test('toGenerateOptions: 工具定义转 ToolSchema；非 function 类型跳过', () => {
  const options = toGenerateOptions({
    messages: [{ role: 'user', content: 'x' }],
    tools: [
      { type: 'function', function: { name: 'read', description: '读文件', parameters: { type: 'object' } } },
      { type: 'web_search' },
    ],
  })
  assert.deepEqual(options.tools, [{ name: 'read', description: '读文件', parameters: { type: 'object' } }])
})

test('toGenerateOptions: assistant.tool_calls 与 tool 结果配对成 DSH 块', () => {
  const options = toGenerateOptions({
    messages: [
      { role: 'user', content: '看下文件' },
      {
        role: 'assistant',
        content: null,
        tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'read', arguments: '{"p":"a.txt"}' } }],
      },
      { role: 'tool', tool_call_id: 'call_1', content: '文件内容' },
    ],
  })
  assert.deepEqual(options.messages[1], {
    role: 'assistant',
    content: [{ type: 'tool-call', id: 'call_1', name: 'read', arguments: '{"p":"a.txt"}' }],
  })
  assert.deepEqual(options.messages[2], {
    role: 'user',
    content: [{ type: 'tool-result', toolCallId: 'call_1', content: [{ type: 'text', text: '文件内容' }] }],
  })
})

/**
 * ⚠ 真实故障（参考实现 issue IKLRIK）：历史里 `function.name: ""` 的调用会被客户端
 * **每轮原样重放**。网关若回 400，整条会话永久不可用（用户没法自愈）。
 * 正确做法：剔除坏调用 + 剔除它的孤儿结果，会话自愈。
 */
test('toGenerateOptions: 名字为空的 tool_call 被剔除，其孤儿结果一并剔除', () => {
  const options = toGenerateOptions({
    messages: [
      { role: 'user', content: 'x' },
      { role: 'assistant', content: '我来调用', tool_calls: [{ id: 'bad', type: 'function', function: { name: '', arguments: '{}' } }] },
      { role: 'tool', tool_call_id: 'bad', content: 'No such tool' },
      { role: 'user', content: 'y' },
    ],
  })
  /** assistant 正文保留（那是用户真看到的内容），坏调用没了。 */
  assert.deepEqual(options.messages[1], { role: 'assistant', content: [{ type: 'text', text: '我来调用' }] })
  /** 孤儿结果整条剔除。 */
  /** user(0) / assistant(1) / user(3) —— 孤儿 tool 与坏调用都没了。 */
  assert.equal(options.messages.length, 3, 'user + assistant(正文保留) + user')
  assert.ok(!options.messages.some((m) => JSON.stringify(m).includes('"bad"')))
})

/**
 * ⚠ 同一 id 上既有坏调用又有好调用时，结果必须**保留** —— 否则好调用变孤儿，
 * 上游照样 400（参考实现对抗审计实测打穿的第一版修法）。
 */
test('toGenerateOptions: 同 id 存在可用调用时，该 id 的工具结果必须保留', () => {
  const options = toGenerateOptions({
    messages: [
      { role: 'user', content: 'x' },
      {
        role: 'assistant',
        content: '两批',
        tool_calls: [
          { id: 'dup', type: 'function', function: { name: '', arguments: '{}' } },
          { id: 'dup', type: 'function', function: { name: 'read', arguments: '{}' } },
        ],
      },
      { role: 'tool', tool_call_id: 'dup', content: '结果' },
    ],
  })
  assert.ok(
    options.messages.some((m) => JSON.stringify(m).includes('"tool-result"')),
    '该 id 上还有可用调用 ⇒ 结果必须留下',
  )
})

test('历史中没有调用的工具结果剔除，保留有效配对', async () => {
  const { buildUpstreamBody } = await import('../lib/anthropic-body.js')
  const options = toGenerateOptions({ messages: [
    { role: 'user', content: '开始' },
    { role: 'tool', tool_call_id: 'missing', content: '孤儿' },
    { role: 'assistant', content: null, tool_calls: [
      { id: 'dup', function: { name: '', arguments: '{}' } },
      { id: 'dup', function: { name: 'read', arguments: '{}' } },
    ] },
    { role: 'tool', tool_call_id: 'dup', content: '有效结果' },
  ] })
  const body = buildUpstreamBody({ options: { ...options, model: 'test' } })
  const blocks = body.messages.flatMap((message) => message.content)
  assert.deepEqual(blocks.filter((block) => block.type === 'tool_result').map((block) => block.tool_use_id), ['dup'])
  assert.ok(blocks.some((block) => block.type === 'tool_use' && block.id === 'dup'))
})

test('toGenerateOptions: 正文为空的 assistant 且调用被剔光 ⇒ 整条剔除', () => {
  const options = toGenerateOptions({
    messages: [
      { role: 'user', content: 'x' },
      { role: 'assistant', content: '', tool_calls: [{ id: 'bad', type: 'function', function: { name: '  ', arguments: '{}' } }] },
    ],
  })
  assert.equal(options.messages.length, 1, '空 assistant 会造成 wire 上的空开头发言')
})

test('toGenerateOptions: tool 消息缺 tool_call_id 报错（真形状错误不该被吞）', () => {
  assert.throws(
    () => toGenerateOptions({ messages: [{ role: 'user', content: 'x' }, { role: 'tool', content: 'y' }] }),
    /require tool_call_id/,
  )
})

test('toGenerateOptions: user 多模态图片转 image 块', () => {
  const options = toGenerateOptions({
    messages: [{
      role: 'user',
      content: [
        { type: 'text', text: '看图' },
        { type: 'image_url', image_url: { url: 'data:image/png;base64,AAA' } },
      ],
    }],
  })
  assert.deepEqual(options.messages[0].content, [
    { type: 'text', text: '看图' },
    { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAA' } },
  ])
})

test('图片经过上游请求体转换后保留 source', async () => {
  const { buildUpstreamBody } = await import('../lib/anthropic-body.js')
  const options = toGenerateOptions({ messages: [{ role: 'user', content: [
    { type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } },
    { type: 'image_url', image_url: 'https://example.org/image.png' },
  ] }] })
  const body = buildUpstreamBody({ options: { ...options, model: 'test' }, supportsImages: true })
  assert.deepEqual(body.messages.flatMap((message) => message.content).filter((block) => block.type === 'image'), [
    { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAAA' } },
    { type: 'image', source: { type: 'url', url: 'https://example.org/image.png' } },
  ])
})

test('contentToText: 字符串直通，块数组只拼 text', () => {
  assert.equal(contentToText('hi'), 'hi')
  assert.equal(contentToText([{ type: 'text', text: 'a' }, { type: 'image_url', image_url: {} }]), 'a')
  assert.equal(contentToText(null), '')
  assert.equal(contentToText(undefined), '')
})

// ── 响应侧 ─────────────────────────────────────────────────────────────────

test('toOpenAiSse: text-delta → content 帧；finish 带 finish_reason', async () => {
  const chunks = [
    { type: 'text-delta', index: 0, text: '你' },
    { type: 'text-delta', index: 0, text: '好' },
    { type: 'usage', usage: { inputTokens: 10, outputTokens: 2 } },
    { type: 'finish', reason: { kind: 'stop' } },
  ]
  const frames = parseSse(await drain(toOpenAiSse(chunks, 'chatcmpl-x', 'GLM-5.3')))
  assert.equal(frames[0].object, 'chat.completion.chunk')
  assert.deepEqual(frames[0].choices[0].delta, { content: '你' })
  assert.deepEqual(frames[1].choices[0].delta, { content: '好' })
  /** finish 帧在 usage 帧**之前**发出（usage 是独立的收尾帧，choices 为空）。 */
  const finishFrame = frames.find((f) => f.choices?.[0]?.finish_reason === 'stop')
  assert.ok(finishFrame, '必须有 finish_reason=stop 的帧')
  /** 用量作为独立一帧（choices 为空）。 */
  const usageFrame = frames.find((f) => f.usage !== undefined)
  assert.equal(usageFrame.usage.prompt_tokens, 10)
  assert.equal(usageFrame.usage.completion_tokens, 2)
  assert.equal(usageFrame.usage.total_tokens, 12)
})

test('toOpenAiSse: reasoning-delta → reasoning_content（不是 reasoning）', async () => {
  const frames = parseSse(await drain(toOpenAiSse(
    [{ type: 'reasoning-delta', index: 0, text: '想想' }, { type: 'finish', reason: { kind: 'stop' } }],
    'id', 'm',
  )))
  assert.deepEqual(frames[0].choices[0].delta, { reasoning_content: '想想' })
  assert.equal(frames[0].choices[0].delta.reasoning, undefined, '两边同时发会让部分客户端重复渲染')
})

test('toOpenAiSse: 工具分片带空 name 不清空已解析的名字', async () => {
  const frames = parseSse(await drain(toOpenAiSse([
    { type: 'tool-call-delta', index: 0, id: 'c1', name: 'read', argumentsDelta: '{"p"' },
    /** 后续分片 name 为空串 —— 真实上游会这样。 */
    { type: 'tool-call-delta', index: 0, id: 'c1', name: '', argumentsDelta: ':1}' },
    { type: 'finish', reason: { kind: 'tool-calls' } },
  ], 'id', 'm')))
  assert.equal(frames[0].choices[0].delta.tool_calls[0].function.name, 'read')
  assert.equal(frames[1].choices[0].delta.tool_calls[0].function.name, 'read', '空串不得覆盖')
  assert.equal(frames.at(-1).choices[0].finish_reason, 'tool_calls')
})

test('toOpenAiSse: 上游错误帧 + 不抛异常', async () => {
  const frames = parseSse(await drain(toOpenAiSse(
    [{ type: 'finish', reason: { kind: 'error', failure: { message: '额度用尽', code: 'QUOTA', status: 429 } } }],
    'id', 'm',
  )))
  assert.equal(frames.length, 1)
  assert.equal(frames[0].choices.length, 0)
  assert.equal(frames[0].error.message, '额度用尽')
})

/**
 * ⚠ finish 门禁的**流式侧**（0.9.7 补齐，与非流式 collectChatCompletion 同口径）：
 * 流结束但没收到 finish chunk = 上游半截断开。此时发 usage/[DONE] 会让客户端
 * 把半截输出当完整结果持久化 —— 必须发 error chunk 且不发 usage 帧。
 */
test('toOpenAiSse: 流缺 finish 时发 error 帧，不发 usage/[DONE] 假装成功', async () => {
  const frames = parseSse(await drain(toOpenAiSse(
    [{ type: 'text-delta', index: 0, text: '半截' }, { type: 'usage', usage: { inputTokens: 1, outputTokens: 1 } }],
    'id', 'm',
  )))
  assert.equal(frames.length, 2, 'text-delta 一帧 + error 一帧，无 usage 帧')
  assert.equal(frames[0].choices[0].delta.content, '半截')
  assert.equal(frames[1].choices.length, 0)
  assert.match(frames[1].error.message, /ended before finish/)
  assert.equal(frames[1].error.code, 'upstream_error')
})

test('collectChatCompletion: 折叠成 chat.completion（content + tool_calls + usage）', async () => {
  const payload = await collectChatCompletion([
    { type: 'text-delta', index: 0, text: '答' },
    { type: 'tool-call-delta', index: 1, id: 'c1', name: 'read', argumentsDelta: '{"p":1}' },
    { type: 'usage', usage: { inputTokens: 5, outputTokens: 3, cachedInputTokens: 2 } },
    { type: 'finish', reason: { kind: 'tool-calls' } },
  ], 'chatcmpl-y', 'GLM-5.3')
  assert.equal(payload.object, 'chat.completion')
  assert.equal(payload.choices[0].message.content, '答')
  assert.equal(payload.choices[0].finish_reason, 'tool_calls')
  assert.deepEqual(payload.choices[0].message.tool_calls, [
    { id: 'c1', type: 'function', function: { name: 'read', arguments: '{"p":1}' } },
  ])
  assert.equal(payload.usage.prompt_tokens_details.cached_tokens, 2)
  assert.equal(payload.usage.prompt_cache_hit_tokens, 2)
})

test('collectChatCompletion: 无正文时 content=null（不是空串）', async () => {
  const payload = await collectChatCompletion(
    [{ type: 'finish', reason: { kind: 'stop' } }],
    'id', 'm',
  )
  assert.equal(payload.choices[0].message.content, null)
})

/**
 * ⚠ 流没有 finish ⇒ 上游半截断开。**必须报错**：谎报成功会让客户端把半截输出
 * 当完整结果持久化（参考实现踩过的同一个坑）。
 */
test('collectChatCompletion: 流缺 finish 时报错（不假装成功）', async () => {
  await assert.rejects(
    () => collectChatCompletion([{ type: 'text-delta', index: 0, text: '半截' }], 'id', 'm'),
    /ended before finish/,
  )
})


/**
 * ⚠ 真实 bug（实现期踩到）：`result.decoder` 是
 * `{ read(): Promise<{done, value?}> }`（plan-client.js 的返回类型注释），
 * **不是**异步生成器。误当生成器 `for await` 消费会报
 * `result.decoder.read is not a function` —— 被 catch 兜住后只发一帧 error
 * chunk，表现为「流式回答只有一个 reasoning 帧就断了」。
 *
 * 本用例用**真实 decoder 形状**驱动整条 HTTP 路径。
 */
test('HTTP: 流式走真实 decoder 形状（read() 而非 for await），帧完整', async () => {
  const { startOpenAiGateway } = await import('../lib/openai-gateway.js')
  /** 分发 key 形态（网关 0.9.5 起只认它）。 */
  const key = `zsp-${(await import('node:crypto')).randomBytes(16).toString('base64url')}`
  const all = [
    { type: 'reasoning-delta', index: 0, text: '思考' },
    { type: 'text-delta', index: 0, text: '回答' },
    { type: 'finish', reason: { kind: 'stop' } },
  ]
  /** 按 plan-client **真实形状**造 decoder：read() 逐个吐，末次 done。 */
  let cursor = 1
  const decoder = {
    async read() {
      if (cursor >= all.length) return { done: true }
      return { done: false, value: all[cursor++] }
    },
    async cancel() {},
  }
  const gateway = await startOpenAiGateway({
    port: 0,
    /** 目录必须有这个模型：0.10.0 起网关按目录做准入（未知模型 → 400，见 S6）。 */
    models: async () => [{ id: 'GLM-5.3-Flash' }],
    log: () => {},
    planClient: { call: async () => ({ head: all.slice(0, 1), decoder }) },
    /** 0.9.5 起鉴权只认分发 key：让本测试的随机 key 有效。 */
    findDistributionKey: (presented) => (presented === key ? { token: key, enabled: true, usage: {} } : undefined),
  })
  try {
    const response = await fetch(`${gateway.baseUrl}/chat/completions`, {
      method: 'POST',
      headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
      body: JSON.stringify({ stream: true, model: 'GLM-5.3-Flash', messages: [{ role: 'user', content: 'hi' }] }),
    })
    const raw = await response.text()
    assert.doesNotMatch(raw, /is not a function/, 'decoder 必须是 read() 形状')
    const frames = raw.split('\n\n').filter((chunk) => chunk.startsWith('data: ') && !chunk.includes('[DONE]'))
      .map((chunk) => JSON.parse(chunk.slice('data: '.length)))
    const deltas = frames.map((frame) => frame.choices?.[0]?.delta).filter(Boolean)
    assert.ok(deltas.some((delta) => delta.reasoning_content === '思考'), 'reasoning 帧')
    assert.ok(deltas.some((delta) => delta.content === '回答'), 'content 帧必须真的发出来')
    assert.ok(frames.some((frame) => frame.choices?.[0]?.finish_reason === 'stop'), 'finish 帧')
  } finally {
    await gateway.close()
  }
})

/**
 * 0.10.0 审计 S6：未知模型必须**在选号之前**被拒。
 *
 * 上游对不存在的模型回 200 + 零内容，`plan-client` 会把它判成「该账号×模型
 * 当日用尽」并 `markModelRateLimited` —— 一次拼错的模型名就能把整个池子标限流到
 * 当日。故网关必须在 `planClient.call` 之前按目录拦住。
 */
test('HTTP: 未知模型返回 400 且绝不触碰 planClient', async () => {
  const { startOpenAiGateway } = await import('../lib/openai-gateway.js')
  const key = `zsp-${(await import('node:crypto')).randomBytes(16).toString('base64url')}`
  let called = 0
  const gateway = await startOpenAiGateway({
    port: 0,
    models: async () => [{ id: 'GLM-5.3-Flash' }, { id: 'GLM-5.3' }],
    log: () => {},
    planClient: {
      call: async () => {
        called += 1
        return { head: [], decoder: undefined }
      },
    },
    findDistributionKey: (presented) => (presented === key ? { token: key, enabled: true, usage: {} } : undefined),
  })
  try {
    const response = await fetch(`${gateway.baseUrl}/chat/completions`, {
      method: 'POST',
      headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'GLM-5.3-Flas（拼错）', messages: [{ role: 'user', content: 'hi' }] }),
    })
    assert.equal(response.status, 400)
    const payload = await response.json()
    assert.equal(payload.error.code, 'model_not_found')
    assert.deepEqual(payload.error.available, ['GLM-5.3-Flash', 'GLM-5.3'])
    assert.equal(called, 0, '未知模型不得进入选号链路（否则账号会被标限流到当日）')

    /** 大小写不敏感匹配成功，且下发的是目录里的规范大小写。 */
    let seenModel
    const okGateway = await startOpenAiGateway({
      port: 0,
      models: async () => [{ id: 'GLM-5.3-Flash' }],
      log: () => {},
      planClient: {
        call: async ({ options }) => {
          seenModel = options.model
          return { head: [{ type: 'text-delta', text: 'x' }, { type: 'finish', reason: { kind: 'stop' } }], decoder: undefined }
        },
      },
      findDistributionKey: (presented) => (presented === key ? { token: key, enabled: true, usage: {} } : undefined),
    })
    try {
      const res2 = await fetch(`${okGateway.baseUrl}/chat/completions`, {
        method: 'POST',
        headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'glm-5.3-flash', messages: [{ role: 'user', content: 'hi' }] }),
      })
      assert.equal(res2.status, 200)
      assert.equal(seenModel, 'GLM-5.3-Flash', '上游应看到目录里的规范 id')
    } finally {
      await okGateway.close()
    }
  } finally {
    await gateway.close()
  }
})

/**
 * 0.10.0 审计 S5：网关**刻意不设 CORS**。
 * 预检不带 Authorization ⇒ 任何 `Access-Control-Allow-Origin: *` 都在鉴权之前生效，
 * 而分发 key 是静态 Bearer：浏览器持钥即可跨源烧额度。
 */
test('HTTP: 预检不再回 Access-Control-Allow-Origin', async () => {
  const { startOpenAiGateway } = await import('../lib/openai-gateway.js')
  const gateway = await startOpenAiGateway({
    port: 0,
    models: async () => [{ id: 'GLM-5.3-Flash' }],
    log: () => {},
    planClient: { call: async () => ({ head: [], decoder: undefined }) },
    findDistributionKey: () => undefined,
  })
  try {
    const response = await fetch(`${gateway.baseUrl}/v1/chat/completions`, {
      method: 'OPTIONS',
      headers: { origin: 'https://evil.example', 'access-control-request-method': 'POST' },
    })
    assert.equal(response.headers.get('access-control-allow-origin'), null)
    assert.notEqual(response.status, 204)
  } finally {
    await gateway.close()
  }
})

/**
 * planClient 交出的是上游 SSE，不是 DSH chunk。不翻译的话折叠器看不到 finish，
 * Chatbox 收到的就是 502 upstream stream ended before finish。
 */
test('HTTP: 上游 SSE 翻译成 chat.completion', async () => {
  const { startOpenAiGateway } = await import('../lib/openai-gateway.js')
  const key = `sk-${'ab'.repeat(24)}`
  const ev = (type, payload) => ({ event: type, data: { type, ...payload } })
  const head = [
    ev('message_start', { message: { model: 'GLM-5.3-Flash', usage: { input_tokens: 3 } } }),
    ev('content_block_start', { index: 0, content_block: { type: 'text', text: '' } }),
    ev('content_block_delta', { index: 0, delta: { type: 'text_delta', text: '好' } }),
  ]
  const rest = [
    ev('content_block_stop', { index: 0 }),
    ev('message_delta', { delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 1 } }),
    ev('message_stop', {}),
  ]
  let cursor = 0
  const gateway = await startOpenAiGateway({
    port: 0,
    models: async () => [{ id: 'GLM-5.3-Flash' }],
    log: () => {},
    planClient: {
      call: async () => ({
        head,
        decoder: {
          async read() {
            if (cursor >= rest.length) return { done: true }
            return { done: false, value: rest[cursor++] }
          },
        },
      }),
    },
    findDistributionKey: (presented) => (presented === key ? { token: key, enabled: true, usage: {} } : undefined),
  })
  try {
    const response = await fetch(`${gateway.baseUrl}/chat/completions`, {
      method: 'POST',
      headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'GLM-5.3-Flash', messages: [{ role: 'user', content: 'hi' }] }),
    })
    assert.equal(response.status, 200)
    const payload = await response.json()
    assert.equal(payload.choices[0].message.content, '好')
    assert.equal(payload.choices[0].finish_reason, 'stop')
  } finally {
    await gateway.close()
  }
})

test('HTTP: 截断的上游 SSE 不产生成功结束或用量', async () => {
  const { startOpenAiGateway } = await import('../lib/openai-gateway.js')
  const key = `sk-${'ab'.repeat(24)}`
  const gateway = await startOpenAiGateway({
    port: 0,
    models: async () => [{ id: 'GLM-5.3-Flash' }],
    planClient: { call: async () => ({ head: [
      { data: { type: 'content_block_start', index: 0, content_block: { type: 'text', text: 'partial' } } },
      { data: { type: 'message_delta', delta: { stop_reason: 'end_turn' } } },
    ] }) },
    findDistributionKey: () => ({ token: key, enabled: true, usage: {} }),
  })
  try {
    for (const stream of [false, true]) {
      const response = await fetch(`${gateway.baseUrl}/chat/completions`, {
        method: 'POST',
        headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'GLM-5.3-Flash', messages: [{ role: 'user', content: 'hi' }], stream }),
      })
      const body = await response.text()
      assert.equal(response.status, stream ? 200 : 502)
      assert.match(body, /ended before message_stop/)
      assert.doesNotMatch(body, /\[DONE\]|"usage"|"finish_reason":"stop"/)
    }
  } finally {
    await gateway.close()
  }
})

test('工具回执只消费此前未配对的调用，排除提前和重复回执', () => {
  const reply = content => ({ role: 'tool', tool_call_id: 'a', content })
  const call = { role: 'assistant', tool_calls: [{ id: 'a', function: { name: 'read', arguments: '{}' } }] }
  const { messages } = toGenerateOptions({ messages: [reply('提前'), call, reply('正常'), reply('重复'), call, reply('复用')] })
  const results = messages.flatMap(m => m.content).filter(b => b.type === 'tool-result')
  assert.deepEqual(results.map(b => b.content[0].text), ['正常', '复用'])
})

test('完整 message 内联工具与分片工具在两个出口均只输出一次', async () => {
  const { AnthropicStreamTranslator } = await import('../lib/stream-translator.js')
  for (const input of [{ x: 1 }, {}]) {
    const block = { type: 'tool_use', id: 'a', name: 'f', input }
    for (const events of [
      [{ type: 'message', content: [block], stop_reason: 'tool_use' }],
      [
        { type: 'content_block_start', index: 0, content_block: block },
        { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: JSON.stringify(input) } },
        { type: 'content_block_stop', index: 0 },
        { type: 'message_delta', delta: { stop_reason: 'tool_use' } },
        { type: 'message_stop' },
      ],
    ]) {
      const translator = new AnthropicStreamTranslator()
      const chunks = events.flatMap(data => translator.push({ data })).concat(translator.finish())
      const result = await collectChatCompletion(chunks, 'id', 'model')
      const frames = parseSse(await drain(toOpenAiSse(chunks, 'id', 'model')))
      for (const calls of [result.choices[0].message.tool_calls, frames.flatMap(f => f.choices[0]?.delta.tool_calls ?? [])]) {
        assert.equal(calls?.length, 1)
        assert.equal(calls[0].id, 'a')
        assert.deepEqual(calls[0].function, { name: 'f', arguments: JSON.stringify(input) })
      }
    }
  }
})

test('流式多块保持顺序，非流式单独累加正文、思考和工具参数', async () => {
  const chunks = [
    { type: 'text-delta', text: 'a' }, { type: 'reasoning-delta', text: 'r' },
    { type: 'text-delta', text: 'b' }, { type: 'reasoning-delta', text: 's' },
    { type: 'tool-call-delta', index: 2, name: 'f', id: 'id', argumentsDelta: '{' },
    { type: 'tool-call-delta', index: 2, name: '', argumentsDelta: '}' },
    { type: 'block-end', index: 2, block: { type: 'tool-call', arguments: '{}' } },
    { type: 'finish', reason: { kind: 'tool-calls' } },
  ]
  const frames = parseSse(await drain(toOpenAiSse(chunks, 'id', 'model')))
  assert.deepEqual(frames.slice(0, 4).map(f => f.choices[0].delta), [
    { content: 'a' }, { reasoning_content: 'r' }, { content: 'b' }, { reasoning_content: 's' },
  ])
  const calls = frames.flatMap(f => f.choices[0]?.delta.tool_calls ?? [])
  assert.deepEqual(calls.map(call => call.function.arguments), ['{', '}'])
  const { message } = (await collectChatCompletion(chunks, 'id', 'model')).choices[0]
  assert.equal(message.content, 'ab')
  assert.equal(message.reasoning_content, 'rs')
  assert.deepEqual(message.tool_calls[0].function, { name: 'f', arguments: '{}' })
})
