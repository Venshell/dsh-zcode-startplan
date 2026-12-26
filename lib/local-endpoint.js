/**
 * 本地 Anthropic 兼容端点（**可选**，默认关闭）。
 *
 * 只有当用户想走 `dsh-llm-pi-ai` 路由（`api: anthropic-messages` + `baseURL`）时才需要它：
 * 此时请求从 DSH 的 pi-ai 适配器打到 `127.0.0.1:<port>/v1/messages`，本文件把它复用
 * 成一次 `ZcodePlanClient.call()`，再把上游事件以 Anthropic SSE 原样写回。
 *
 * ## 为什么端口与 token 必须固定/持久化
 *
 * profile 里配好的 `baseURL` 与 `apiKeyEnv` 指向它们；端口每次变、token 每次重新随机，
 * 那份配置就每次重启都失效（表现为 404 或 401）。故：
 * - 端口默认 17899（`config.endpoint.port`），被占用时回退随机并在日志/状态里如实告知；
 * - token 首次生成后落盘到数据目录（`endpoint-token.txt`，600）。
 */

import { mediaError } from './media-settings.js'
import { readBody, INFERENCE_BODY_BYTES, inferenceBodyBudget } from './http-body.js'
import { writeFrame } from './http-stream.js'
import { AnthropicStreamTranslator, messageToEvents } from './stream-translator.js'
import { createServer } from 'node:http'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

/**
 * 解析配置端口（`0` = 随机）。
 * @param {unknown} raw
 * @param {number} fallback
 */
export function resolvePort(raw, fallback = 17_899) {
  if (raw === undefined || raw === null || String(raw).trim().length === 0) return fallback
  const value = Number(raw)
  if (!Number.isFinite(value) || value < 0 || value > 65_535) return fallback
  return Math.floor(value)
}

/** 解析访问 token：环境变量 → 数据目录文件 → 新生成后落盘。 */
export function resolveEndpointToken(dataDir, env = process.env) {
  const fromEnv = env['ZCODE_START_PLAN_TOKEN']?.trim()
  if (typeof fromEnv === 'string' && fromEnv.length > 0) return fromEnv
  const file = join(dataDir, 'endpoint-token.txt')
  const readSaved = () => {
    const saved = readFileSync(file, 'utf8').trim()
    if (saved.length < 16) throw Object.assign(new Error('令牌文件内容无效'), { code: 'INVALID_TOKEN_FILE' })
    return saved
  }
  const persistenceError = (error) => {
    const code = typeof error?.code === 'string' && /^[A-Z0-9_]+$/.test(error.code) ? error.code : 'IO_ERROR'
    return new Error(`本地端点令牌持久化失败（${code}），请检查数据目录权限或设置 ZCODE_START_PLAN_TOKEN`)
  }
  try {
    return readSaved()
  } catch (error) {
    if (error?.code !== 'ENOENT') throw persistenceError(error)
  }
  const token = globalThis.crypto.randomUUID().replace(/-/g, '') + globalThis.crypto.randomUUID().replace(/-/g, '')
  try {
    mkdirSync(dataDir, { recursive: true })
    writeFileSync(file, token, { mode: 0o600, flag: 'wx' })
  } catch (error) {
    if (error?.code === 'EEXIST') {
      try {
        return readSaved()
      } catch (readError) {
        throw persistenceError(readError)
      }
    }
    throw persistenceError(error)
  }
  return token
}

/**
 * 启动本地端点。
 *
 * @param {{
 *   port?: number,
 *   host?: string,
 *   token: string,
 *   planClient: import('./plan-client.js').ZcodePlanClient,
 *   models: () => Promise<Array<any>>,
 *   log?: (message: string) => void,
 * }} options
 */
export async function startLocalEndpoint(options) {
  const host = options.host ?? '127.0.0.1'
  const token = options.token
  const log = options.log ?? (() => {})
  const requestedPort = options.port ?? 17_899

  const server = createServer((req, res) => {
    void handle(req, res).catch((error) => {
      log(`[endpoint] 未捕获错误：${String(error)}`)
      try {
        res.writeHead(500, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ type: 'error', error: { type: 'api_error', message: String(error) } }))
      } catch {
        // 响应可能已开始。
      }
    })
  })

  async function handle(req, res) {
    const url = new URL(req.url ?? '/', `http://${host}`)
    if (url.pathname === '/health') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ok: true }))
      return
    }
    if (url.pathname === '/v1/models') {
      const models = await options.models()
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(
        JSON.stringify({
          data: models.map((model) => ({
            id: model.id,
            type: 'model',
            display_name: model.name ?? model.id,
            created_at: new Date(0).toISOString(),
          })),
          has_more: false,
        }),
      )
      return
    }
    if (url.pathname !== '/v1/messages' || req.method !== 'POST') {
      res.writeHead(404, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ type: 'error', error: { type: 'not_found_error', message: `未知端点 ${url.pathname}` } }))
      return
    }
    if (req.headers['authorization'] !== `Bearer ${token}` && req.headers['x-api-key'] !== token) {
      res.writeHead(401, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ type: 'error', error: { type: 'authentication_error', message: '本地端点访问令牌无效' } }))
      return
    }

    let body
    try {
      const lease = await readBody(req, INFERENCE_BODY_BYTES, inferenceBodyBudget)
      res.once('finish', lease.release)
      res.once('close', lease.release)
      body = JSON.parse(lease.body)
    } catch (error) {
      const oversized = error?.code === 'BODY_TOO_LARGE'
      const full = error?.code === 'BODY_BUDGET_FULL'
      res.writeHead(oversized ? 413 : full ? 503 : 400, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ type: 'error', error: { type: full ? 'api_error' : 'invalid_request_error', message: oversized ? error.message : full ? '推理请求繁忙，请稍后重试' : '请求体不是合法 JSON' } }))
      return
    }

    const streaming = body.stream === true || body.stream === 'true'
    const abort = new AbortController()
    res.on('close', () => {
      /** 客户端断开 → 立刻取消上游（否则白耗额度）。 */
      if (!res.writableEnded) abort.abort()
    })

    let result
    try {
      result = await options.planClient.call({
        options: {
          ...toGenerateOptions(body),
          provider: 'zcode-start-plan',
          signal: abort.signal,
        },
        maxTokens: body.max_tokens,
        signal: abort.signal,
        mediaModeOverride: body.media_mode,
        mediaHttp: true,
      })
    } catch (error) {
      const expose = error?.expose === true
      const status = expose && Number.isInteger(error?.status) && error.status >= 400 && error.status <= 599 ? error.status : 502
      res.writeHead(status, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ type: 'error', error: { type: expose && typeof error?.code === 'string' ? error.code : 'api_error', message: expose ? String(error.message ?? 'upstream error') : 'upstream error' } }))
      return
    }

    const termination = new AnthropicStreamTranslator()
    const upstreamEvents = async function* () {
      for (const event of result.head ?? []) {
        if (abort.signal.aborted) return
        yield event
      }
      if (result.decoder !== undefined) {
        while (!abort.signal.aborted) {
          const next = await result.decoder.read()
          if (next.done === true || abort.signal.aborted) break
          if (next.value !== undefined) yield next.value
        }
      }
    }
    if (!streaming) {
      /**
       * 非流式：先读干 decoder 余量再折叠。
       * ⚠ `result.head` 只是「首帧切片」（plan-client 读到首帧就返回，好尽早判定
       * 零内容/业务错误）；正文增量全在 `result.decoder` 里。只折叠 head 会把回答
       * 截成开头几个字 —— 流式分支有读 decoder，这里此前漏了（pi-ai 路线几乎总走
       * 流式所以没暴露；ZCode CLI 冒烟实测踩中）。
       */
      const events = []
      let message
      try {
        for await (const event of upstreamEvents()) {
          termination.observeTermination(event)
          events.push(event)
          if (termination.error !== undefined) break
        }
        if (!termination.completed) throw new Error(termination.error?.message ?? 'upstream stream ended before finish')
        const completeMessage = events.find((event) => event?.data?.type === 'message' &&
          Array.isArray(event.data.content) && typeof event.data.stop_reason === 'string')?.data
        message = completeMessage ?? collapseToMessage(events)
      } catch (error) {
        log(`[endpoint] 上游响应失败：${error instanceof SyntaxError ? "工具参数 JSON 无效" : String(error)}`)
        res.writeHead(502, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ type: 'error', error: { type: 'api_error', message: 'upstream error' } }))
        return
      }
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify(message))
      return
    }

    /**
     * 流式转发。
     *
     * ⚠ **finish 门禁**（0.10.0 审计 P5，与 openai-gateway 同口径）：
     * 流结束但未出现 `message_stop` 或完整 message，且没有流内 `error`，
     * 即为上游半截断开。此时不得安静 `res.end()`，Anthropic 客户端
     * 会把半截输出当完整结果持久化（docs/local-endpoints.md「协议陷阱」表）。
     * 正确形态：补发一帧 `event: error`，让客户端明确知道流不完整。
     */
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' })
    const writeEvent = (eventName, data) =>
      writeFrame(res, `event: ${eventName}\ndata: ${JSON.stringify(data)}\n\n`)
    try {
      for await (const event of upstreamEvents()) {
        if (abort.signal.aborted) return
        termination.observeTermination(event)
        const data = event?.data
        if (data === undefined) continue
        const frames = data.type === 'message' ? messageToEvents(data) : [event]
        for (const frame of frames) {
          if (!await writeEvent(frame.event ?? frame.data?.type ?? 'message', frame.data)) return
        }
        if (termination.error !== undefined) break
      }
    } catch (error) {
      log(`[endpoint] 上游流失败：${String(error)}`)
    }
    if (!termination.completed && termination.error === undefined && !res.destroyed && !abort.signal.aborted) {
      log('[endpoint] ⚠ 上游流在 finish 之前结束（半截响应）：向客户端补发 error 帧')
      await writeEvent('error', {
        type: 'error',
        error: { type: 'api_error', message: 'upstream stream ended before finish' },
      })
    }
    if (!res.destroyed) res.end()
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
    log(`[endpoint] ⚠ 端口 ${requestedPort} 不可用（${error.code}），已回退随机端口`)
    await listen(0)
    actualPort = server.address().port
  }

  const baseUrl = `http://${host}:${actualPort}`
  log(`[endpoint] 已监听 ${baseUrl}`)

  return {
    port: actualPort,
    baseUrl,
    token,
    async close() {
      await new Promise((resolve) => server.close(() => resolve()))
    },
  }
}

/**
 * 把 Anthropic Messages 请求体翻成 DSH 的 GenerateOptions。
 *
 * pi-ai 发来的 body 已经是 Anthropic 形态（`system` / `messages` / `tools`），
 * 这里逆变换回 DSH 词汇，好让 `buildUpstreamBody` 再统一注入身份块与日期块。
 */
export function toGenerateOptions(body) {
  const systemText = Array.isArray(body.system)
    ? body.system.filter((block) => block?.type === 'text').map((block) => block.text).join('\n\n')
    : typeof body.system === 'string'
      ? body.system
      : undefined

  const messages = (Array.isArray(body.messages) ? body.messages : []).map((message) => ({
    role: message.role === 'assistant' ? 'assistant' : 'user',
    content: toDshContent(message.content),
  }))

  const tools = (Array.isArray(body.tools) ? body.tools : []).map((tool) => ({
    name: tool.name,
    description: tool.description,
    parameters: tool.input_schema ?? tool.parameters,
  }))

  /**
   * 思考档位（1.0.8）：`buildUpstreamBody` 现在会把 `reasoningEffort` 映射成
   * `output_config.effort`，所以这条逆映射必须**对称**存在 —— 缺了它，走本地
   * 端点的客户端（pi-ai 路线）发来的 `output_config.effort` 会被丢掉，
   * 表现为「直连适配器能切档、本地端点切档无效」。
   *
   * 只认字符串；脏值不透传（`effortWireFields` 在出口还会再校验一次）。
   */
  const effort = body.output_config?.effort

  return {
    model: body.model,
    ...(systemText !== undefined ? { system: [{ type: 'text', text: systemText }] } : {}),
    messages,
    ...(tools.length > 0 ? { tools } : {}),
    ...(typeof body.temperature === 'number' ? { temperature: body.temperature } : {}),
    ...(typeof effort === 'string' && effort.trim().length > 0 ? { reasoningEffort: effort.trim() } : {}),
  }
}

/** Anthropic content → DSH content blocks。 */
function toDshContent(content) {
  if (typeof content === 'string') return [{ type: 'text', text: content }]
  if (!Array.isArray(content)) return []
  const out = []
  for (const block of content) {
    if (block?.type === 'text' && typeof block.text === 'string') out.push({ type: 'text', text: block.text })
    else if (block?.type === 'tool_use') {
      out.push({ type: 'tool-call', id: block.id, name: block.name, arguments: block.input ?? {} })
    } else if (block?.type === 'tool_result') {
      out.push({
        type: 'tool-result',
        toolCallId: block.tool_use_id,
        output: typeof block.content === 'string' ? block.content : JSON.stringify(block.content ?? ''),
        isError: block.is_error === true,
      })
    } else if (block?.type === 'image' && block.source?.type === 'url' && typeof block.source.url === 'string') {
      out.push({ type: 'image', source: { type: 'url', url: block.source.url } })
    } else if (block?.type === 'image') {
      if (block.source?.type !== 'base64' || typeof block.source.data !== 'string' || typeof block.source.media_type !== 'string') {
        throw mediaError('INVALID_IMAGE_DATA', 400, '图片来源、数据或媒体类型缺失')
      }
      out.push({
        type: 'image',
        source: { type: 'base64', media_type: block.source.media_type, data: block.source.data },
      })
    }
  }
  return out
}

/** 把一段流事件折叠成一个 Anthropic message（非流式请求用）。 */
function collapseToMessage(head) {
  const content = []
  let usage = { input_tokens: 0, output_tokens: 0 }
  let stopReason = 'end_turn'
  const partialJson = new Map()
  for (const event of head) {
    const data = event.data
    if (data === undefined) continue
    if (data.type === 'message_start') {
      usage = { ...usage, ...(data.message?.usage ?? {}) }
    } else if (data.type === 'content_block_start') {
      content[data.index] = { ...data.content_block }
    } else if (data.type === 'content_block_delta') {
      const block = content[data.index]
      if (block === undefined) continue
      const delta = data.delta ?? {}
      if (delta.type === 'text_delta') block.text = (block.text ?? '') + delta.text
      else if (delta.type === 'thinking_delta') block.thinking = (block.thinking ?? '') + delta.thinking
      else if (delta.type === 'input_json_delta') {
        const current = partialJson.get(data.index) ?? ''
        partialJson.set(data.index, current + delta.partial_json)
      }
    } else if (data.type === 'message_delta') {
      if (typeof data.delta?.stop_reason === 'string') stopReason = data.delta.stop_reason
      usage = { ...usage, ...(data.usage ?? {}) }
    }
  }
  for (const [index, raw] of partialJson) {
    const block = content[index]
    if (block === undefined) continue
    // 起始 input 是占位对象。只有收到分片才用拼好的 JSON 替换内联参数。
    const input = JSON.parse(raw)
    if (input === null || typeof input !== 'object' || Array.isArray(input)) {
      throw new Error('invalid upstream tool input')
    }
    block.input = input
  }
  return {
    id: `msg_${Math.random().toString(36).slice(2)}`,
    type: 'message',
    role: 'assistant',
    model: 'zcode-start-plan',
    content: content.filter(Boolean),
    stop_reason: stopReason,
    stop_sequence: null,
    usage,
  }
}
