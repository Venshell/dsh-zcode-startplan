/**
 * 本地 **OpenAI 兼容端点**：`/v1/chat/completions` + `/v1/models`。
 *
 * ## 它是什么 / 不是什么
 *
 * 本文件与 `local-endpoint.js`（Anthropic 格式 `/v1/messages`）**并列**：
 * 两者都是「把 DSH 的 StreamChunk 翻译成某个 HTTP 协议」的出口，回落到同一个
 * `planClient.call()` —— 账号池、换号、captcha、限流全部复用，不另起一套。
 *
 * 用途：让**任意 OpenAI 兼容客户端**（Codex / Cline / Continue / 自写脚本）
 * 直接用 `baseURL = http://127.0.0.1:<port>/v1` + `apiKey = <插件生成的 key>`
 * 消耗账号池额度。
 *
 * ## 与 `local-endpoint.js` 的取舍
 *
 * 那份 Anthropic 出口是「原样转发上游 SSE」，字节级透传、零翻译，可靠但只服务
 * 一类客户端。OpenAI 这边**必须真翻译**（两边 chunk 词汇完全不同），故这里
 * 严格对齐参考实现 `deepseek-harness-codearts` 的 `openai-gateway/` 三件套
 * （`stream.ts` / `messages.ts` / `auth.ts`）的实测结论 —— 尤其下面这几个坑：
 *
 * | 坑 | 症状 | 对策 |
 * |---|---|---|
 * | `typeof x === 'string'` vs `!== undefined` | 真实 SSE 里 `content` 与 `reasoning_content` **另一侧恒为 null** ⇒ `.length` 在 null 上崩，首帧就炸 | 一律 `typeof === 'string'` |
 * | 孤儿 `tool` 消息 | 上游 400，而坏历史每轮原样重放 ⇒ **会话永久报废** | 发请求前剔除配对已坏的结果 |
 * | 分片带空 `function.name` | 清空已解析的工具名 ⇒ `unknown tool ""` | 只接受非空覆盖 |
 * | 上游 `{status:200}` 表业务失败 | 原样透出会让「额度用尽」在客户端眼里读成**成功** | 状态码门禁 400–599 |
 */

import { mediaError } from './media-settings.js'
import { readBody, INFERENCE_BODY_BYTES, inferenceBodyBudget } from './http-body.js'
import { writeFrame } from './http-stream.js'
import { createServer } from 'node:http'
import { randomUUID } from 'node:crypto'
import { checkDistributionKey } from './distribution-keys.js'
import { checkModelId } from './model-catalog.js'
import { AnthropicStreamTranslator } from './stream-translator.js'

/**
 * 启动 OpenAI 兼容端点。
 *
 * @param {{
 *   port?: number,
 *   host?: string,
 *   planClient: any,
 *   models: () => Promise<Array<any>>,
 *   log?: (message: string) => void,
 * }} options
 */
export async function startOpenAiGateway(options) {
  const host = options.host ?? '127.0.0.1'
  const log = options.log ?? (() => {})
  const requestedPort = options.port ?? 17_900

  const server = createServer((req, res) => {
    void handle(req, res).catch((error) => {
      log(`[openai-gateway] 未捕获错误：${String(error)}`)
      try {
        jsonError(res, 500, 'server_error', String(error))
      } catch {
        // 响应可能已开始。
      }
    })
  })

  async function handle(req, res) {
    /**
     * ⚠ **刻意不设 CORS**（0.10.0 审计 S5）。
     *
     * 旧实现有一个 `OPTIONS` 分支，回 `access-control-allow-origin: *`。问题是：
     * ① 预检请求**带不了 Authorization** ⇒ 该分支必然发生在鉴权之前；
     * ② 分发 key 是静态 Bearer，浏览器一旦持有它，任意网页都能跨源拿它对账号池
     *    烧额度（CORS 是浏览器侧的「谁可以读响应」，不是服务端的访问控制）。
     * 本网关的消费方是 Codex / Cline / Continue 这类**本地原生客户端**，它们不受
     * 同源策略约束，不需要 CORS。需要浏览器端调用的用户请用服务端反代，而不是
     * 在这里放开通配。
     */
    const url = new URL(req.url ?? '/', `http://${host}`)

    /** 健康检查刻意**不需要** key（探活工具不该持凭据）。 */
    if (url.pathname === '/health') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ok: true }))
      return
    }

    /**
     * 鉴权（0.9.5）：**只认分发 key**——主 apiKey 已废除（用户决策）。
     * 没创建任何分发 key 时网关拒绝所有请求；限额/禁用判定在此一并完成。
     */
    const presented = extractBearer(req)
    const distKey = options.findDistributionKey?.(presented)
    const rejection = distKey === undefined
      ? (presented === null ? 'Missing API key' : '无效的分发 key')
      : checkDistributionKey(distKey)
    if (rejection !== null) {
      jsonError(res, distKey === undefined ? 401 : 429, distKey === undefined ? 'invalid_api_key' : 'quota_exceeded', rejection)
      return
    }

    const path = (url.pathname.replace(/\/+$/, '') || '/')
    /**
     * 模型列表。除规范的 `/v1/models` 外，兼容客户端常打的几种路径：
     * 尾斜杠、baseURL 已经带 `/v1` 再拼一次、以及只写 `/models`。
     *
     * 条目带上 `permission` / `root` / 非 0 的 `created`。缺这些字段时，
     * Chatbox 一类客户端会把 200 响应当成空列表丢掉。
     */
    if (req.method === 'GET' && (path === '/v1/models' || path === '/models' || path === '/v1/v1/models')) {
      const models = await options.models().catch(() => [])
      const data = models
        .filter((model) => typeof model?.id === 'string' && model.id.length > 0)
        .map((model) => openAiModel(model.id))
      log(`[openai-gateway] GET ${path} → ${data.length} 个模型${data.length > 0 ? `：${data.map((model) => model.id).join(', ')}` : ''}`)
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ object: 'list', data }))
      return
    }
    const modelItem = /^\/(?:v1\/(?:v1\/)?)?models\/([^/]+)$/.exec(path)
    if (req.method === 'GET' && modelItem !== null) {
      const models = await options.models().catch(() => [])
      const wanted = decodeURIComponent(modelItem[1])
      const hit = models.find((model) => typeof model?.id === 'string' && model.id.toLowerCase() === wanted.toLowerCase())
      if (hit === undefined) {
        jsonError(res, 404, 'model_not_found', `未知模型 ${wanted}`)
        return
      }
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify(openAiModel(hit.id)))
      return
    }

    if (path !== '/v1/chat/completions' || req.method !== 'POST') {
      jsonError(res, 404, 'not_found', `未知端点 ${url.pathname}（支持 GET /v1/models、POST /v1/chat/completions）`)
      return
    }

    let body
    try {
      const lease = await readBody(req, INFERENCE_BODY_BYTES, inferenceBodyBudget)
      res.once('finish', lease.release)
      res.once('close', lease.release)
      body = JSON.parse(lease.body)
    } catch (error) {
      jsonError(res, error?.code === 'BODY_TOO_LARGE' ? 413 : error?.code === 'BODY_BUDGET_FULL' ? 503 : 400, 'invalid_request_error', error?.code === 'BODY_BUDGET_FULL' ? '推理请求繁忙，请稍后重试' : String(error?.message ?? error))
      return
    }

    let generateOptions
    try {
      generateOptions = toGenerateOptions(body)
    } catch (error) {
      jsonError(res, 400, error?.expose === true ? error.code : 'invalid_request_error', String(error?.message ?? error))
      return
    }

    /**
     * 模型 id 准入（0.10.0 审计 S6）：**必须在 `planClient.call` 之前**。
     *
     * `plan-client` 按模型选号；上游对不存在的模型回 200 + 零内容，而被判成
     * 「该账号×模型当日用尽」⇒ 一次拼错的模型名就能把整个池子标限流到当日。
     * 目录取不到（空）时不拦（见 model-catalog.js）。
     */
    const catalog = await options.models().catch(() => [])
    const modelCheck = checkModelId(body?.model, catalog)
    if (!modelCheck.ok) {
      log(`[openai-gateway] 拒绝未知模型请求：${modelCheck.reason}`)
      res.writeHead(400, { 'content-type': 'application/json' })
      res.end(
        JSON.stringify({
          error: {
            message: modelCheck.reason,
            type: 'invalid_request_error',
            code: 'model_not_found',
            available: modelCheck.available,
          },
        }),
      )
      return
    }

    const abort = new AbortController()
    res.on('close', () => {
      /** 客户端断开 → 立刻取消上游（否则白耗额度）。 */
      if (!res.writableEnded) abort.abort()
    })

    const streaming = body?.stream === true || body?.stream === 'true'
    /**
     * 用目录里的**规范大小写**继续（大小写不敏感匹配后的归一），并**剥掉
     * `@acct:` 钉定后缀**：那个后缀是本插件的历史形态，对上游无意义，带着它
     * 发出去 = 未知模型 = 零内容 = 账号被标限流。
     */
    const model = modelCheck.id
    generateOptions = { ...generateOptions, model }
    const requestId = `chatcmpl-${randomUUID()}`

    /**
     * 分发 key 钉定账号（0.9.4）：`accountId` 非空 ⇒ 强制选号到该账号
     * （plan-client 的 `pinnedAccountId` 语义：只看它、绝不换号）。
     * 未绑定 = 整个账号池按 expiry 顺序选号。
     * ⚠ provider 保持基础名（钉定语义由 `pinnedAccountId` 承载，不经 @acct 后缀）。
     */
    const pinnedOptions = distKey?.accountId
      ? { ...generateOptions, provider: 'zcode-start-plan', pinnedAccountId: distKey.accountId }
      : { ...generateOptions, provider: 'zcode-start-plan' }

    let result
    try {
      result = await options.planClient.call({
        options: pinnedOptions,
        maxTokens: generateOptions.maxTokens,
        signal: abort.signal,
        mediaModeOverride: body.media_mode,
        mediaHttp: true,
      })
    } catch (error) {
      const expose = error?.expose === true
      const status = expose && Number.isInteger(error?.status) && error.status >= 400 && error.status <= 599 ? error.status : 502
      jsonError(res, status, expose && typeof error?.code === 'string' ? error.code : 'server_error', expose ? String(error.message ?? 'upstream error') : 'upstream error')
      return
    }

    /**
     * 把 head + decoder 余量合成一条异步序列。
     *
     * ⚠ `result.decoder` **不是**异步生成器，而是
     * `{ read(): Promise<{done, value?}>, cancel? }`（见 plan-client.js 的返回
     * 类型注释）。此前误当生成器 `for await` 消费，运行期报
     * `result.decoder.read is not a function` —— 而它被 catch 兜住后只发一帧
     * error chunk，表现为「流式回答只有一个 reasoning 帧就断了」。
     *
     * 分发 key 的用量记账（0.9.4/0.9.5）：**在生成器内部旁路观察**每个 chunk
     * 抓 `usage` 块，流收尾时回写一次。⚠ 不能另起协程 `for await` 消费同一个
     * 生成器 —— 两个消费者互相抢帧（实测：记账协程把 head 里的 reasoning 帧
     * 吃掉，客户端丢内容）。
     */
    let distUsage
    const observe = (chunk) => {
      if (distKey === undefined || chunk === null || typeof chunk !== 'object') return
      if (chunk.type === 'usage' && chunk.usage !== undefined) distUsage = chunk.usage
    }
    const flushDistUsage = async () => {
      if (distKey === undefined || distUsage === undefined) return
      const usage = distUsage
      distUsage = undefined
      try {
        await options.recordUsage?.(distKey.token, {
          inputTokens: usage.inputTokens ?? 0,
          outputTokens: usage.outputTokens ?? 0,
        })
      } catch {
        // 记账失败不该让响应出错（响应已发出）。
      }
    }
    const translator = new AnthropicStreamTranslator()
    let sawSse = false
    let completed = false
    /**
     * `planClient.call` 交出来的是上游 SSE 事件（`{ event, data }`），不是 DSH chunk。
     * 宿主对话走 adapter 里的翻译器；这里先前把 SSE 原样送进 OpenAI 折叠，
     * 认不出 `finish`，于是 Chatbox 每次对话都收到 502
     * `upstream stream ended before finish`。单测仍直接喂 DSH chunk，两条都要认。
     */
    function* translate(event) {
      if (event?.type === 'message') event = { data: event }
      if (event !== null && typeof event === 'object' && typeof event.type !== 'string' && (event.data !== undefined || typeof event.event === 'string')) {
        sawSse = true
        for (const chunk of translator.push(event)) {
          observe(chunk)
          yield chunk
        }
        return
      }
      observe(event)
      if (event?.type === 'finish' && !['error', 'aborted'].includes(event.reason?.kind)) completed = true
      yield event
    }
    const chunks = (async function* () {
      for (const event of result.head ?? []) yield* translate(event)
      const decoder = result.decoder
      if (decoder !== undefined && typeof decoder.read === 'function') {
        for (;;) {
          const next = await decoder.read()
          if (next === undefined || next.done === true) break
          if (next.value !== undefined) yield* translate(next.value)
        }
      }
      if (sawSse) {
        for (const chunk of translator.finish()) {
          if (chunk.type === 'finish' && !['error', 'aborted'].includes(chunk.reason?.kind)) completed = true
          observe(chunk)
          yield chunk
        }
      }
      /** 流自然收尾 ⇒ 记账（abort 打断时消费方 break，走不到这里 = 少记优于多记）。 */
      await flushDistUsage()
    })()

    if (!streaming) {
      try {
        const payload = await collectChatCompletion(chunks, requestId, model)
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify(payload))
      } catch (error) {
        jsonError(res, 502, 'server_error', String(error?.message ?? error))
      }
      return
    }

    res.writeHead(200, {
      'content-type': 'text/event-stream',
      'cache-control': 'no-cache',
      connection: 'keep-alive',
    })
    try {
      for await (const line of toOpenAiSse(chunks, requestId, model)) {
        if (!await writeFrame(res, line)) return
      }
    } catch (error) {
      /** 流已开始：只能回一帧错误 chunk（HTTP 状态码已经发出去了）。 */
      if (!res.destroyed && !res.writableEnded) {
        await writeFrame(res, `data: ${JSON.stringify({
          id: requestId,
          object: 'chat.completion.chunk',
          created: Math.floor(Date.now() / 1000),
          model,
          choices: [],
          error: { message: String(error?.message ?? error), type: 'server_error', code: 'upstream_error' },
        })}\n\n`)
      }
    }
    if (!res.destroyed && !res.writableEnded) {
      if (completed) res.write('data: [DONE]\n\n')
      res.end()
    }
  }

  const listen = (port) =>
    new Promise((resolve, reject) => {
      const onError = (error) => {
        server.removeListener('listening', onListening)
        reject(error)
      }
      const onListening = () => {
        server.removeListener('error', onError)
        resolve()
      }
      server.once('error', onError)
      server.once('listening', onListening)
      server.listen(port, host)
    })

  let actualPort
  try {
    await listen(requestedPort)
    actualPort = server.address().port
  } catch (error) {
    if (requestedPort === 0 || (error?.code !== 'EADDRINUSE' && error?.code !== 'EACCES')) throw error
    log(`[openai-gateway] ⚠ 端口 ${requestedPort} 不可用（${error.code}），已回退随机端口`)
    await listen(0)
    actualPort = server.address().port
  }

  const baseUrl = `http://${host}:${actualPort}/v1`
  log(`[openai-gateway] 已监听 ${baseUrl}`)

  return {
    port: actualPort,
    host,
    baseUrl,
    async close() {
      await new Promise((resolve) => server.close(() => resolve()))
    },
  }
}

/** 从请求里取 presented key（Bearer 优先，x-api-key 兜底）；无 = null。 */
function extractBearer(req) {
  const header = req.headers['authorization']
  if (typeof header === 'string') {
    const trimmed = header.trim()
    const match = /^Bearer\s+(\S+)/i.exec(trimmed)
    /** 有的客户端不写 Bearer，直接把 `sk-…` 放在 Authorization 里。 */
    const value = (match?.[1] ?? trimmed).trim()
    if (value.length > 0 && !/^Bearer$/i.test(value)) return value
  }
  const alt = req.headers['x-api-key']
  return typeof alt === 'string' && alt.trim().length > 0 ? alt.trim() : null
}

/** OpenAI `/v1/models` 条目。`created: 0` 会被部分客户端当成无效项滤掉。 */
function openAiModel(id) {
  const created = Math.floor(Date.now() / 1000)
  return {
    id,
    object: 'model',
    created,
    owned_by: 'zcode-start-plan',
    root: id,
    parent: null,
    permission: [{
      id: `modelperm-${id}`,
      object: 'model_permission',
      created,
      allow_create_engine: false,
      allow_sampling: true,
      allow_logprobs: true,
      allow_search_indices: false,
      allow_view: true,
      allow_fine_tuning: false,
      organization: '*',
      group: null,
      is_blocking: false,
    }],
  }
}

function jsonError(res, status, code, message) {
  if (res.writableEnded) return
  res.writeHead(status, { 'content-type': 'application/json' })
  res.end(JSON.stringify({ error: { message, type: code, code } }))
}

// ── OpenAI 请求 → DSH GenerateOptions ───────────────────────────────────────

/**
 * 把 OpenAI `/v1/chat/completions` 请求体翻成 DSH 的 GenerateOptions。
 *
 * ⚠ 缺 `messages` 直接报错：空 messages 到底层会变成一条奇怪的请求，不如在
 * 入口就明确拒绝（与参考实现同口径）。
 * ⚠ `tool_choice` 只支持 `auto` / `none`：其余取值（`required`、指名某个函数）
 * DSH 侧表达不出来，静默降级会让客户端以为约束生效了。
 */
export function toGenerateOptions(body) {
  if (!Array.isArray(body?.messages) || body.messages.length === 0) {
    throw new Error('messages must be a non-empty array')
  }
  if (body.tool_choice !== undefined && body.tool_choice !== 'auto' && body.tool_choice !== 'none') {
    throw new Error('only tool_choice auto and none are supported')
  }

  const maxTokens = num(body.max_completion_tokens) ?? num(body.max_tokens)
  const temperature = num(body.temperature)
  const stop = typeof body.stop === 'string'
    ? [body.stop]
    : Array.isArray(body.stop) && body.stop.every((item) => typeof item === 'string')
      ? body.stop
      : undefined

  const tools = convertTools(body.tools)
  if (body.tool_choice === 'none' && tools !== undefined && tools.length > 0) {
    throw new Error('tool_choice "none" with tools cannot be represented')
  }

  /** 只登记已转换且尚未收到回执的调用。 */
  const callIds = new Set()
  const messages = []
  /** 调用方 system 提示词的折叠处（见返回值注释：为什么进 `system` 而不是留消息）。 */
  const systemParts = []
  for (const message of body.messages) {
    const converted = convertMessage(message, callIds)
    /** `undefined` = 整条剔除（绝不 push 空消息充数）。 */
    if (converted === undefined) continue
    if (converted.role === 'system') {
      /** 可用文本已在 convertMessage 内过滤过（空 system 返回 undefined）。 */
      for (const block of converted.content) systemParts.push(block.text)
      continue
    }
    messages.push(converted)
  }
  /** 多条 system 消息按序拼成一段（Anthropic system 是请求级属性，无顺序歧义）。 */
  const system = systemParts.length > 0 ? systemParts.join('\n\n') : undefined

  /**
   * 调用方 system 提示词必须落在 `system` 字段（**不是**留在消息里）：
   * `buildUpstreamBody`（anthropic-body.js）只认 `options.system`，把消息里的
   * `role:'system'` 全部过滤掉 —— 不折叠的话，OpenAI 客户端的 system prompt
   * 会被静默丢弃。上游准入不受影响（官方身份块由 `buildZcodeSystemBlocks`
   * 结构性注入并排在最前，调用方内容追加在其后），但「模型完全不遵循
   * 客户端人设」这类怪象的根源就是它（issue #6 第六节「请求形状指纹」的
   * 间接教训：准入判据在身份块，身份块之后的 caller system 不能丢）。
   */
  /**
   * 思考档位（1.0.8）：OpenAI 协议侧叫 `reasoning_effort`（Chat Completions 的
   * 标准字段），DSH 词汇是 `reasoningEffort`。
   *
   * ⚠ 与 `local-endpoint.js` 的同名函数**不是**同一份实现（那是 Anthropic
   * Messages 形态，读 `output_config.effort`）。两处都要补 —— 只补一处会变成
   * 「OpenAI 客户端能切档、Anthropic 客户端切档无效」（或反过来）。
   * ⚠ 出口 `effortWireFields` 还会再校验一次取值，这里只做形态转换，
   * 不重复白名单（否则两处白名单迟早漂移）。
   */
  const reasoningEffort = typeof body.reasoning_effort === 'string' && body.reasoning_effort.trim().length > 0
    ? body.reasoning_effort.trim()
    : undefined

  return {
    messages,
    ...(system === undefined ? {} : { system }),
    ...(tools === undefined ? {} : { tools }),
    ...(maxTokens === undefined ? {} : { maxTokens }),
    ...(temperature === undefined ? {} : { temperature }),
    ...(stop === undefined ? {} : { stop }),
    ...(reasoningEffort === undefined ? {} : { reasoningEffort }),
  }
}

function num(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

/** 把多模态/字符串 content 展平成纯文本。 */
export function contentToText(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .filter((block) => block !== null && typeof block === 'object' && block.type === 'text')
    .map((block) => (typeof block.text === 'string' ? block.text : ''))
    .join('')
}

/** 工具名判据：trim 后非空（空白名上游同样拒）。**只有这一份判据。** */
function hasUsableToolName(name) {
  return typeof name === 'string' && name.trim().length > 0
}

/** 工具调用 id 判据：非空字符串。⚠ 刻意**不 trim**（id 是不透明标识符）。 */
function isUsableToolCallId(value) {
  return typeof value === 'string' && value.length > 0
}

/** 单条 OpenAI 消息 → DSH Message；`undefined` = 整条剔除。 */
function convertMessage(raw, callIds) {
  if (raw === null || typeof raw !== 'object') throw new Error('messages entries must be objects')
  const role = raw.role

  if (role === 'system' || role === 'developer') {
    const text = contentToText(raw.content)
    if (text.length === 0) return undefined
    return { role: 'system', content: [{ type: 'text', text }] }
  }

  if (role === 'user') {
    const parts = []
    if (typeof raw.content === 'string') {
      parts.push({ type: 'text', text: raw.content })
    } else if (Array.isArray(raw.content)) {
      for (const block of raw.content) {
        if (block === null || typeof block !== 'object') continue
        if (block.type === 'text' && typeof block.text === 'string') {
          parts.push({ type: 'text', text: block.text })
        } else if (block.type === 'image_url') {
          /** ⚠ 图片只在 user 角色被接受；上游只认这一种形态。 */
          const url = typeof block.image_url === 'string' ? block.image_url : block.image_url?.url
          if (typeof url !== 'string' || !url.length) throw mediaError('INVALID_IMAGE_DATA', 400, '图片地址缺失')
          const inline = /^data:(image\/[a-z0-9.+-]+);base64,([a-z0-9+/=]+)$/i.exec(url)
          parts.push({
            type: 'image',
            source: inline
              ? { type: 'base64', media_type: inline[1], data: inline[2] }
              : { type: 'url', url },
          })
        }
      }
    }
    if (parts.length === 0) return undefined
    return { role: 'user', content: parts }
  }

  if (role === 'assistant') {
    const content = []
    const text = contentToText(raw.content)
    if (text.length > 0) content.push({ type: 'text', text })
    if (Array.isArray(raw.tool_calls)) {
      for (const call of raw.tool_calls) {
        if (call === null || typeof call !== 'object') continue
        /**
         * ⚠ 名字不可用的调用**剔除**而非报错：坏块会被客户端每轮原样重放，
         * 网关直接 400 等于让整条会话永久不可用（参考实现 issue IKLRIK）。
         * 但 `id` / `arguments` 缺失仍报错 —— 那是真形状错误，剔除会静默丢掉
         * 模型真实发起的调用。
         */
        if (!hasUsableToolName(call.function?.name)) continue
        if (!isUsableToolCallId(call.id)) throw new Error('assistant.tool_calls contains an invalid function call')
        if (typeof call.function?.arguments !== 'string') {
          throw new Error('assistant.tool_calls contains an invalid function call')
        }
        callIds.add(call.id)
        content.push({ type: 'tool-call', id: call.id, name: call.function.name, arguments: call.function.arguments })
      }
    }
    /**
     * ⚠ 调用全被剔光且正文为空 ⇒ 整条剔除。留着会变成 wire 上一条**空的开头
     * assistant 发言**（实测让 OpenAI 兼容端点回 model_param_invalid）。
     * ⚠ 正文非空的（模型真实发言）必须留下 —— 那是用户界面上看到的内容。
     */
    if (content.length === 0) return undefined
    return { role: 'assistant', content }
  }

  if (role === 'tool') {
    if (!isUsableToolCallId(raw.tool_call_id)) throw new Error('tool messages require tool_call_id')
    /** 配对已坏 ⇒ 结果成孤儿，必须一并剔除（上游对孤儿结果同样 400）。 */
    if (!callIds.delete(raw.tool_call_id)) return undefined
    const parts = typeof raw.content === 'string'
      ? [{ type: 'text', text: raw.content }]
      : Array.isArray(raw.content)
        ? raw.content
          .filter((block) => block !== null && typeof block === 'object' && block.type === 'text' && typeof block.text === 'string')
          .map((block) => ({ type: 'text', text: block.text }))
        : []
    return {
      role: 'user',
      content: [{ type: 'tool-result', toolCallId: raw.tool_call_id, content: parts }],
    }
  }

  throw new Error(`unsupported message role: ${String(role)}`)
}

/** Chat 形状的 tools → DSH ToolSchema。 */
function convertTools(raw) {
  if (raw === undefined || raw === null) return undefined
  if (!Array.isArray(raw)) throw new Error('tools must be an array')
  const out = []
  for (const tool of raw) {
    if (tool === null || typeof tool !== 'object') continue
    if (tool.type !== undefined && tool.type !== 'function') continue
    const fn = tool.function
    if (fn === null || typeof fn !== 'object' || !hasUsableToolName(fn.name)) continue
    out.push({
      name: fn.name,
      ...(typeof fn.description === 'string' ? { description: fn.description } : {}),
      /** `parameters` 原样透传：这是模型看的 schema，网关不做改写。 */
      ...(fn.parameters !== undefined ? { parameters: fn.parameters } : {}),
    })
  }
  return out.length > 0 ? out : undefined
}

// ── DSH StreamChunk → OpenAI chunk ─────────────────────────────────────────

/** DSH finish reason → OpenAI `finish_reason`。 */
function finishReason(reason) {
  switch (reason?.kind) {
    case 'stop': return 'stop'
    case 'tool-calls': return 'tool_calls'
    case 'max-tokens': return 'length'
    case 'aborted': return 'error'
    case 'error': return 'error'
    default: return 'stop'
  }
}

/**
 * DSH usage → OpenAI `usage`。
 *
 * ⚠ `prompt_tokens` 含缓存命中（DSH 的 `inputTokens` 口径），`cached_tokens`
 * 是它的**子集**；两个明细字段（官方形态）必须给 —— 标准客户端只认官方名字。
 */
function usageJson(usage) {
  if (usage === null || typeof usage !== 'object') return undefined
  const input = num(usage.inputTokens) ?? 0
  const output = num(usage.outputTokens) ?? 0
  const cached = num(usage.cachedInputTokens) ?? num(usage.cacheReadTokens) ?? 0
  const reasoning = num(usage.reasoningTokens)
  return {
    prompt_tokens: input,
    completion_tokens: output,
    total_tokens: input + output,
    prompt_tokens_details: { cached_tokens: cached },
    ...(reasoning === undefined
      ? {}
      : { reasoning_tokens: reasoning, completion_tokens_details: { reasoning_tokens: reasoning } }),
    ...(cached > 0 ? { prompt_cache_hit_tokens: cached } : {}),
  }
}

function baseChunk(id, model, delta, finish) {
  return {
    id,
    object: 'chat.completion.chunk',
    created: Math.floor(Date.now() / 1000),
    model,
    choices: [{ index: 0, delta, finish_reason: finish ?? null }],
  }
}

/**
 * 单块消费：返回要发出去的 `delta`（或 `undefined` = 该块不产生帧）。
 *
 * ⚠ `reasoning-delta` 映射到 **`reasoning_content`**（DeepSeek 系私有名，
 * 也是 Cline/qoder 等客户端读的那个）；不映射 `reasoning` —— 那是另一家
 * （Cline 的 `{"delta":{"reasoning":…}}`）的写法，两边同时发会让部分客户端重复渲染。
 */
function consumeChunk(state, chunk) {
  switch (chunk?.type) {
    case 'text-delta':
      return { delta: { content: chunk.text ?? '' } }
    case 'reasoning-delta':
      return { delta: { reasoning_content: chunk.text ?? '' } }
    case 'tool-call-delta': {
      let tool = state.tools.get(chunk.index)
      if (tool === undefined) {
        tool = { id: String(chunk.id ?? ''), arguments: '' }
        state.tools.set(chunk.index, tool)
      }
      /** ⚠ 只接受**非空**覆盖：后续分片带空串会清空已解析的工具名。 */
      if (typeof chunk.id === 'string' && chunk.id.length > 0) tool.id = chunk.id
      if (typeof chunk.name === 'string' && chunk.name.length > 0) tool.name = chunk.name
      const argsDelta = typeof chunk.argumentsDelta === 'string' ? chunk.argumentsDelta : ''
      return {
        delta: {
          tool_calls: [{
            index: chunk.index,
            id: tool.id,
            type: 'function',
            function: {
              ...(tool.name === undefined ? {} : { name: tool.name }),
              arguments: argsDelta,
            },
          }],
        },
      }
    }
    case 'usage':
      state.usage = chunk.usage
      return undefined
    case 'finish': {
      const reason = chunk.reason ?? { kind: 'stop' }
      if (reason.kind === 'error' || reason.kind === 'aborted') {
        return { error: reason.failure ?? { message: `DSH model request ${reason.kind}` } }
      }
      state.finishReason = finishReason(reason)
      return { delta: {}, finish: state.finishReason }
    }
    case 'block-end': {
      // 完整 message 可能只有内联 input。已有增量时不能重放整块参数。
      const block = chunk.block
      if (block?.type !== 'tool-call' || state.tools.has(chunk.index)) return undefined
      return consumeChunk(state, {
        type: 'tool-call-delta', index: chunk.index, id: block.id, name: block.name,
        argumentsDelta: block.arguments,
      })
    }
    case 'block-start':
    default:
      return undefined
  }
}

/**
 * 上游失败 → OpenAI 错误体 + 状态码。
 *
 * ⚠ **门禁 400–599**：上游有时用 `{status: 200}` 表示业务失败（额度用尽），
 * 原样透出会让客户端把失败读成成功。
 */
function normalizeUpstreamFailure(failure) {
  const raw = num(failure?.status)
  const status = raw !== undefined && raw >= 400 && raw <= 599 ? raw : 502
  return {
    status,
    type: typeof failure?.type === 'string' ? failure.type : 'server_error',
    code: typeof failure?.code === 'string' ? failure.code : 'upstream_error',
    message: typeof failure?.message === 'string' && failure.message.length > 0
      ? failure.message
      : 'upstream error',
  }
}

/**
 * 流式：DSH chunk 序列 → OpenAI SSE 行。
 *
 * ⚠ **finish 门禁**（与 `collectChatCompletion` 同口径）：流结束但没收到
 * `finish` chunk = 上游半截断开。此时**不得**发 usage/[DONE] —— 那会让客户端
 * 把半截输出当完整结果持久化（docs/local-endpoints.md「协议陷阱」表）。
 * 正确形态：发一帧 error chunk，让客户端明确知道流不完整。
 */
export async function* toOpenAiSse(chunks, requestId, model) {
  const state = { tools: new Map() }
  for await (const chunk of chunks) {
    const event = consumeChunk(state, chunk)
    if (chunk?.type === 'block-end') state.tools.delete(chunk.index)
    if (event === undefined) continue
    if (event.error !== undefined) {
      const normalized = normalizeUpstreamFailure(event.error)
      yield `data: ${JSON.stringify({
        id: requestId,
        object: 'chat.completion.chunk',
        created: Math.floor(Date.now() / 1000),
        model,
        choices: [],
        error: { message: normalized.message, type: normalized.type, code: normalized.code },
      })}\n\n`
      return
    }
    if (event.delta !== undefined) {
      yield `data: ${JSON.stringify(baseChunk(requestId, model, event.delta, event.finish))}\n\n`
    }
  }
  if (state.finishReason === undefined) {
    yield `data: ${JSON.stringify({
      id: requestId,
      object: 'chat.completion.chunk',
      created: Math.floor(Date.now() / 1000),
      model,
      choices: [],
      error: { message: 'upstream stream ended before finish', type: 'server_error', code: 'upstream_error' },
    })}\n\n`
    return
  }
  /** 用量作为最后一帧（`stream_options.include_usage` 的通行形态）。 */
  const usage = usageJson(state.usage)
  if (usage !== undefined) {
    yield `data: ${JSON.stringify({
      id: requestId,
      object: 'chat.completion.chunk',
      created: Math.floor(Date.now() / 1000),
      model,
      choices: [],
      usage,
    })}\n\n`
  }
}

/** 非流式：把整条流折叠成一个 `chat.completion`。 */
export async function collectChatCompletion(chunks, requestId, model) {
  const state = { content: '', reasoning: '', tools: new Map(), usage: undefined, finishReason: undefined }
  for await (const chunk of chunks) {
    const event = consumeChunk(state, chunk)
    // 只在非流式模式下汇总全文。流式出口只保存未结束工具块的标识。
    const delta = event?.delta
    if (typeof delta?.content === 'string') state.content += delta.content
    if (typeof delta?.reasoning_content === 'string') state.reasoning += delta.reasoning_content
    for (const call of delta?.tool_calls ?? []) {
      state.tools.get(call.index).arguments += call.function.arguments
    }
    if (event?.error !== undefined) {
      const normalized = normalizeUpstreamFailure(event.error)
      throw new Error(normalized.message)
    }
  }
  if (state.finishReason === undefined) {
    /** 流没有 finish ⇒ 上游半截断开。报错而不是假装成功（谎报会让半截输出被持久化）。 */
    throw new Error('upstream stream ended before finish')
  }
  const toolCalls = [...state.tools.entries()]
    .sort(([a], [b]) => a - b)
    .map(([, tool]) => ({
      id: tool.id,
      type: 'function',
      function: { name: tool.name ?? '', arguments: tool.arguments },
    }))
  const message = {
    role: 'assistant',
    content: state.content.length > 0 ? state.content : null,
    ...(state.reasoning.length === 0 ? {} : { reasoning_content: state.reasoning }),
    ...(toolCalls.length === 0 ? {} : { tool_calls: toolCalls }),
  }
  const usage = usageJson(state.usage)
  return {
    id: requestId,
    object: 'chat.completion',
    created: Math.floor(Date.now() / 1000),
    model,
    choices: [{ index: 0, message, finish_reason: state.finishReason }],
    ...(usage === undefined ? {} : { usage }),
  }
}
