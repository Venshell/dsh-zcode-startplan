/**
 * 请求体组装：把 DSH 的 `GenerateOptions`（provider-neutral 词汇）翻成
 * zcode-plan 端点要求的 Anthropic Messages 形态。
 *
 * ## 五道准入闸门（缺一即 3012 / 3007 / 静默丢弃，且 3012 有账号冷却惩罚）
 *
 * 1. **官方身份块（逐字）**：`system` 必须以官方身份块结构**开头**（cliPrefix + stable 段），
 *    否则 `3012 unusual activity`。判据不只是「存在」，而是**逐字节匹配**当前官方版本：
 *    ```
 *    变体                                     结果
 *    [S0, S1]                                200 ★
 *    [S0, S1 + 任意尾巴]                     200 ★（尾部追加无害）
 *    [S0, S1 少 1 个尾字符]                  405
 *    [S0, S1 中间改 1 个字符]                405
 *    [前缀垃圾, S0, S1]                      405
 *    [S0, 垃圾, S1]                          405
 *    [3.x 旧文案, ...]                       405
 *    ```
 *    ⇒ 文本随官方版本演进（3.x → 4.0.0 已变），**改版本号就必须同步改这里**。
 *    调用方（DSH）的 system 内容**追加在最后**，不得前置。
 *    ⚠ 与闸门 5（app_version ≥ 3.19.0）**必须同时满足**：只补一个仍不通，
 *    且版本过低时的失败形态是「200 + 64 字节空体」，不是 3012（见 upstream.js）。
 * 2. **首轮日期块**：第一条 user 消息的 content **数组**最前面插一个
 *    `<system-reminder>` 日期块（纯文本 content 会被转成块数组）。幂等：已以此开头则跳过。
 * 3. **tools 缓存断点**：只在**最后一个** tool 上打 `cache_control` —— Anthropic 缓存是
 *    前缀式的，一个断点即覆盖 system + 全部 tools；单请求最多 4 个断点。
 * 4. **system 块数 ≤ 3（issue #7）**：上游对 `system` **数组长度**有硬上限，第 4 块
 *    无论内容必 `405 + 3012`。本插件只发 **2 块**（cliPrefix / 合并尾块），给宿主
 *    fetch 链上可能包装 `globalThis.fetch` 的第三方插件（上下文管理、代理、遥测类）
 *    留 1 块余量；`clampSystemBlocks` 在 `buildUpstreamBody` 出口兜底。
 * 5. **app_version ≥ 3.19.0**：见 `upstream.js` 的 `ZCODE_VERSION_GATED_MIN_APP_VERSION`。
 *    低于此值时上游**静默丢弃**（200 + 64 字节 `{"code":0,...}` 空体），不报错 ——
 *    这是「额度明明有却说用尽」的根因。
 */

/**
 * 第一块：CLI 身份前缀（官方以此开头，35 字符）。
 * ⚠ 不要"优化"这段文本：1.0.6 起准入判据是**逐字节等于当前官方原文**
 * （少 1 个尾字符、中间改 1 个字符、前置垃圾都是 `405 + 3012`），不是前缀结构。
 *
 * ## 文本出处（Apache-2.0，可放心逐字使用）
 *
 * 身份块文本的许可证出处是开源 ZCode 仓库
 * [zai-org/ZCode](https://github.com/zai-org/ZCode)（Apache-2.0）的
 * `apps/zcode-cli/packages/core/src/context/sections/identity.ts`
 * —— `buildIdentityPrompt()` 的 intro / `SECURITY_NOTICE` / `buildHarnessBlock()`。
 * ⚠ 1.0.6 起准入原文是**当前官方客户端**的身份块，不再保证与该仓库快照逐字一致；
 * 现行原文以本文件的 `OFFICIAL_CLI_PREFIX` / `OFFICIAL_STABLE_SECTIONS` 为准。
 * 上游以 Apache-2.0 授权；本仓库以 GPL-3.0-or-later 发布（两者兼容，FSF 确认）。
 * 历史上经由 bonus-plan-4-open-zcode / a137460387/zcode2api 从官方 bundle 反解获得，
 * 现在源头已公开，出处以此仓库为准。
 */
export const OFFICIAL_CLI_PREFIX = "You are ZCode, an interactive agent"

/**
 * 第二块：stable 段（多段用 `\n\n` 连接）。
 *
 * ⚠ 只发**准入必需**的部分。官方完整身份块还含 ~5KB 的 dynamic 段
 * （`# Communicating with the user` / `# Context management`），那是给壳内
 * coding agent 的行为指令，与准入无关，且会被放在 system 开头**压过**调用方的
 * prompt（表现为「啰嗦、慢」）—— 所以这里刻意不发。
 */
export const OFFICIAL_STABLE_SECTIONS = Object.freeze([
  "\nYou are an agent working with the user toward their goals, using your own judgment along the way.\n\nIMPORTANT: Assist with authorized security testing, defensive security, CTF challenges, and educational contexts. Refuse requests for destructive techniques, DoS attacks, mass targeting, supply chain compromise, or detection evasion for malicious purposes. Dual-use security tools (C2 frameworks, credential testing, exploit development) require clear authorization context: pentesting engagements, CTF competitions, security research, or defensive use cases.\n\n# Harness\n - Text you output outside of tool use is displayed to the user as Github-flavored markdown in a terminal.\n - Tools run behind a user-selected permission mode; a denied call means the user declined it — adjust, don't retry verbatim.\n - The system may send updates, reminders, or modifications to rules via mid-conversation system turns. These are system-controlled, unlike function results. Hooks may intercept tool calls; treat hook output as user feedback.\n - Prefer the dedicated file/search tools over shell commands when one fits. Independent tool calls can run in parallel in one response.\n - Reference code as `file_path:line_number` — it's clickable.",
])


/** `<system-reminder>` 日期块的固定文案（官方逐字）。 */
const CONTEXT_PREFIX_INTRO = "As you answer the user's questions, you can use the following context:"

/** 结尾段（⚠ 前有 **6 个空格**缩进，官方逐字如此）。 */
const CONTEXT_PREFIX_OUTRO =
  '      IMPORTANT: this context may or may not be relevant to your tasks. ' +
  'You should not respond to this context unless it is highly relevant to your task.'

/** 本地时区的 ISO 日期（官方用本地日期，**不是** UTC）。 */
export function formatLocalIsoDate(date = new Date()) {
  const pad = (value) => String(value).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
}

/** 构造 `<system-reminder>` 上下文块（整块是**一个** text 块）。 */
export function buildContextPrefixBlock(now = new Date()) {
  const body = [
    CONTEXT_PREFIX_INTRO,
    `# currentDate\nToday's date is ${formatLocalIsoDate(now)}.`,
    '',
    CONTEXT_PREFIX_OUTRO,
  ].join('\n')
  return { type: 'text', text: `<system-reminder>${body}</system-reminder>` }
}

/** 判断一条消息的 content 是否已经以日期块开头（幂等判据）。 */
function startsWithSystemReminder(content) {
  if (typeof content === 'string') return content.startsWith('<system-reminder>')
  if (Array.isArray(content)) {
    const first = content[0]
    return typeof first?.text === 'string' && first.text.startsWith('<system-reminder>')
  }
  return false
}

/**
 * 给**首轮 user 消息**的 content 数组最前面插入日期块。
 *
 * 规则（官方行为）：只处理第一条消息且必须是 user；幂等；纯文本 content 转块数组。
 */
export function withContextPrefix(messages, now = new Date()) {
  const out = messages.map((message) => ({ ...message }))
  const first = out[0]
  if (first === undefined || first.role !== 'user') return out
  if (startsWithSystemReminder(first.content)) return out

  const prefix = buildContextPrefixBlock(now)
  if (Array.isArray(first.content)) first.content = [prefix, ...first.content]
  else if (typeof first.content === 'string') first.content = [prefix, { type: 'text', text: first.content }]
  else first.content = [prefix]
  return out
}

/** # Environment 段。 */
export function buildEnvironmentSection(options) {
  const cwd = typeof options.cwd === 'string' && options.cwd.trim().length > 0 ? options.cwd : '.'
  const provider = options.provider ?? 'zcode'
  const model = options.model ?? 'glm-5.3-flash'
  const platform = options.platform ?? process.platform
  return [
    '# Environment',
    'You have been invoked in the following environment:',
    ` - Primary working directory: ${cwd}`,
    ` - Platform: ${platform}`,
    ` - Shell: ${platform === 'win32' ? 'powershell' : 'bash'}`,
    ` - You are powered by the model named ${provider}/${model}.`,
  ].join('\n')
}

/**
 * 构造官方形态的 system 块数组。
 *
 * 结构（准入所需的最小 2 块，issue #7）：
 *   block[0] = cliPrefix ← 准入必需（结构判据看「开头是身份块」）
 *   block[1] = stable + `# Environment` + 调用方 system（`\n\n` 合并）
 *
 * ⚠ 上游对 `system` **数组长度**有硬上限 3 块，第 4 块无论内容必 3012（issue #7）。
 * 宿主的 fetch 链上可能有第三方插件包装 `globalThis.fetch`（上下文管理、代理、
 * 遥测类），在转发时再追加自己的 system 块 —— 那发生在 `#fetchImpl` **之后**，
 * 插件侧日志看不到。这里只发 2 块，给包装器留 1 块余量（2+1=3 通过；3+1=4 必挂）。
 * ⚠ cliPrefix 必须独占 block[0]：判据是「以身份块开头」，合并任何内容进第一块
 * 都可能在风控更新后破坏前缀匹配。
 * ⚠ 只在**最后一块**打 cache_control（前缀式缓存，一个断点覆盖面最大）。
 */
export function buildZcodeSystemBlocks(callerSystem, options = {}) {
  const stable = OFFICIAL_STABLE_SECTIONS.join('\n\n')
  const environment = buildEnvironmentSection(options)
  const callerText =
    typeof callerSystem === 'string' && callerSystem.trim().length > 0 ? callerSystem : undefined
  const tail =
    callerText === undefined ? `${stable}\n\n${environment}` : `${stable}\n\n${environment}\n\n${callerText}`
  const blocks = [
    { type: 'text', text: OFFICIAL_CLI_PREFIX },
    { type: 'text', text: tail },
  ]
  const last = blocks[blocks.length - 1]
  if (last !== undefined) last.cache_control = { type: 'ephemeral' }
  return blocks
}

/** 上游 system 块数硬上限（issue #7）：超出即 3012。 */
export const MAX_SYSTEM_BLOCKS = 3

/**
 * 出口兜底（issue #7）：把超过 3 块的 system 数组裁剪到上限内 —— 超出部分
 * `\n\n` 并入最后一块（cache_control 跟着最后一块走，语义不变）。正常情况下
 * `buildZcodeSystemBlocks` 只产 2 块，走不到这里；它防御的是调用方在拿到 body
 * 之后、发出去之前自己再追加块（如本地端点透传路径）。
 */
export function clampSystemBlocks(system) {
  if (!Array.isArray(system) || system.length <= MAX_SYSTEM_BLOCKS) return system
  const head = system.slice(0, MAX_SYSTEM_BLOCKS - 1)
  const overflow = system
    .slice(MAX_SYSTEM_BLOCKS - 1)
    .map((block) => (typeof block?.text === 'string' ? block.text : ''))
    .filter((text) => text.length > 0)
    .join('\n\n')
  const lastBlock = system[system.length - 1]
  return [...head, { ...lastBlock, text: overflow }]
}

/** 把任意形态的 system 归一成块数组（Anthropic 允许字符串或块数组）。 */
export function normalizeSystem(system) {
  if (typeof system === 'string') {
    return system.trim().length > 0 ? [{ type: 'text', text: system }] : []
  }
  if (!Array.isArray(system)) return []
  const blocks = []
  for (const item of system) {
    if (typeof item !== 'object' || item === null) continue
    if (item.type !== 'text' || typeof item.text !== 'string') continue
    const block = { type: 'text', text: item.text }
    if (item.cache_control?.type === 'ephemeral') block.cache_control = { type: 'ephemeral' }
    blocks.push(block)
  }
  return blocks
}

/** 给工具表的**最后一个**工具打缓存断点。 */
export function withToolCacheBreakpoint(tools) {
  if (!Array.isArray(tools) || tools.length === 0) return []
  return tools.map((tool, index) =>
    index === tools.length - 1 ? { ...tool, cache_control: { type: 'ephemeral' } } : { ...tool },
  )
}

/**
 * DSH 工具定义 → Anthropic 工具声明。
 *
 * @param {readonly any[]} tools DSH 的 ToolDefinition 列表
 * @returns {Array<any>}
 */
export function convertTools(tools) {
  if (!Array.isArray(tools) || tools.length === 0) return []
  const out = []
  for (const tool of tools) {
    if (typeof tool?.name !== 'string' || typeof tool?.parameters !== 'object' || tool.parameters === null) continue
    const schema = { ...tool.parameters }
    /** Anthropic 要求顶层 type=object；DSH 的 schema 本来就满足，缺失时补上。 */
    if (schema.type === undefined) schema.type = 'object'
    /** Anthropic 不接受 `$schema` 之类的键。 */
    delete schema['$schema']
    delete schema['additionalProperties']
    out.push({
      name: tool.name,
      ...(typeof tool.description === 'string' && tool.description.length > 0 ? { description: tool.description } : {}),
      input_schema: schema,
    })
  }
  return withToolCacheBreakpoint(out)
}

/** DSH 保存的是原始 JSON 字符串；Anthropic tool_use.input 要求对象。 */
function parseToolArguments(raw) {
  if (typeof raw === 'object' && raw !== null && !Array.isArray(raw)) return raw
  if (typeof raw !== 'string' || raw.length === 0) return {}
  try {
    const value = JSON.parse(raw)
    return typeof value === 'object' && value !== null && !Array.isArray(value) ? value : {}
  } catch {
    return {}
  }
}

/** 单值取第一个字符串字段（工具表列出的键按序尝试）。 */
function pickString(value, ...keys) {
  if (typeof value !== 'object' || value === null) return undefined
  for (const key of keys) {
    const item = value[key]
    if (typeof item === 'string' && item.length > 0) return item
  }
  return undefined
}

/**
 * 把 DSH 的 `ImageAttachmentRef`（宿主 `ImageBlock.attachment`，持久引用）转成
 * Anthropic 的 base64 image 块。
 *
 * ## 宿主契约（rc.3 实测，这是「图片被静默丢弃」的根因）
 *
 * DSH 传给适配器的 image 块是 `{ type: 'image', attachment: ImageAttachmentRef }`
 * （`dsh-llm/lib/types` 的 `ImageBlock`），**不是** base64。引用形态（实测
 * `attachment-local` 后端）：
 *
 * ```
 * { attachmentId: 'sha256:<hex>', mediaType: 'image/png', width, height, bytes, name? }
 * ```
 *
 * 字节要经附件服务 `readImageRequest(ref, target)` 解析（见 `resolveImages`）；
 * 这里只做**已解析字节 → wire 块**的纯转换。
 *
 * @param {any} ref DSH 的 ImageAttachmentRef
 * @param {Uint8Array} data 请求图片字节
 * @returns {Record<string, unknown>} Anthropic base64 image 块
 */
export function imageBlockFromAttachment(ref, data) {
  const base64 =
    typeof Buffer !== 'undefined' && typeof Buffer.from === 'function'
      ? Buffer.from(data).toString('base64')
      : bytesToBase64(data)
  return {
    type: 'image',
    source: {
      type: 'base64',
      media_type: typeof ref?.mediaType === 'string' ? ref.mediaType : 'image/png',
      data: base64,
    },
  }
}

/** 纯 JS base64（无 Node Buffer 的环境兜底）。 */
function bytesToBase64(bytes) {
  const table = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'
  let out = ''
  for (let index = 0; index < bytes.length; index += 3) {
    const remaining = bytes.length - index
    const b0 = bytes[index]
    const b1 = remaining > 1 ? bytes[index + 1] : 0
    const b2 = remaining > 2 ? bytes[index + 2] : 0
    out += table[b0 >> 2]
    out += table[((b0 & 0x03) << 4) | (b1 >> 4)]
    out += remaining > 1 ? table[((b1 & 0x0f) << 2) | (b2 >> 6)] : '='
    out += remaining > 2 ? table[b2 & 0x3f] : '='
  }
  return out
}

/**
 * 图片块的宿主 attachment 引用 id（`pickString` 依次试三个字段名）。
 * `imageOccurrences` 与 `convertContent` 共用同一份判据 —— 两处各写一份曾在
 * 字段名集合漂移时产生过「预扫描到了、转换时丢图」的隐患。
 */
const attachmentIdOf = (block) => pickString(block.attachment, 'attachmentId', 'attachment_id', 'id')

/**
 * 遍历一条消息 content 里的图片引用（宿主 `ImageBlock` 形态优先，兼容内联 base64）。
 *
 * @param {readonly any[]} blocks
 * @returns {Array<{ index: number, attachmentId: string, ref: any, inline?: { mediaType: string, data: string } }>}
 */
export function imageOccurrences(blocks) {
  if (!Array.isArray(blocks)) return []
  const found = []
  for (let index = 0; index < blocks.length; index += 1) {
    const block = blocks[index]
    if (block === null || typeof block !== 'object' || block.type !== 'image') continue
    /** 宿主流派：持久引用（attachment + attachmentId）。 */
    const attachmentId = attachmentIdOf(block)
    if (typeof attachmentId === 'string' && attachmentId.length > 0) {
      found.push({ index, attachmentId, ref: block.attachment })
      continue
    }
    /** 防御：内联 base64（旧测试/其他宿主形态）原样携带，不需要解析。 */
    if (block.source?.type === 'base64' && typeof block.source.data === 'string') {
      found.push({
        index,
        attachmentId: `inline:${index}`,
        ref: null,
        inline: { mediaType: block.source.media_type ?? 'image/png', data: block.source.data },
      })
    }
  }
  return found
}

/**
 * DSH content blocks → Anthropic content blocks。
 *
 * 支持 text / image / tool-call / tool-result；
 * 其余块（file 等）在 DSH 侧已被投影成文本或占位，这里保守丢弃。
 *
 * ⚠ **丢弃必须留痕**（0.10.0 审计 P6）：此前 default 分支静默 `break`，注释说
 * 「记一条提示」但实际一个字节都没输出 —— 用户看到的是「发出去的东西模型看不见」，
 * 却无从判断是哪一类块被丢。现在通过 `options.onDrop(type)` 把块类型报给调用方
 * （`plan-client` 打一条 warn；同一请求内相同类型去重，避免刷屏）。
 *
 * ## 图片的两种形态
 *
 * 1. **宿主流派（实际形态）**：`{ type: 'image', attachment: ImageAttachmentRef }`
 *    —— 持久引用。字节由调用方先经 `resolveImages()` 从附件服务解析好，
 *    以 `resolvedImages: Map<attachmentId, {data, ref}>` 传入；查不到的引用
 *    以占位文本替换（不再静默丢弃——那会让用户以为发了图，模型却什么都看不到）。
 * 2. **内联形态（防御性兼容）**：`{ type: 'image', source: { type: 'base64'|'url', … } }`
 *    —— 旧测试与其他宿主形态，原样转换。
 *
 * @param {readonly any[]} blocks
 * @param {{
 *   supportsImages?: boolean,
 *   resolvedImages?: Map<string, { data: Uint8Array, ref: any }>,
 *   onDrop?: (type: string, block: any) => void,
 * }} [options]
 * @returns {Array<any>}
 */
export function convertContent(blocks, options = {}) {
  if (typeof blocks === 'string') return [{ type: 'text', text: blocks }]
  if (!Array.isArray(blocks)) return []
  const onDrop = typeof options.onDrop === 'function' ? options.onDrop : undefined
  const out = []
  for (const block of blocks) {
    if (block === null || typeof block !== 'object') continue
    switch (block.type) {
      case 'text':
        if (typeof block.text === 'string' && block.text.length > 0) out.push({ type: 'text', text: block.text })
        break
      case 'image': {
        if (options.supportsImages === false) {
          out.push({ type: 'text', text: '[image omitted: this model does not accept image input]' })
          break
        }
        /** ① 宿主流派：持久引用 → 已解析字节。 */
        const attachmentId = attachmentIdOf(block)
        if (typeof attachmentId === 'string' && attachmentId.length > 0) {
          const resolved = options.resolvedImages?.get(attachmentId)
          if (resolved !== undefined) {
            out.push(imageBlockFromAttachment(resolved.ref ?? block.attachment, resolved.data))
          } else {
            out.push({
              type: 'text',
              text: `[image omitted: attachment ${attachmentId.slice(0, 15)}… could not be loaded from the attachment store]`,
            })
          }
          break
        }
        /** ② 防御：内联 base64 / url。 */
        const source = block.source
        if (source?.type === 'base64' && typeof source.data === 'string') {
          out.push({
            type: 'image',
            source: { type: 'base64', media_type: source.media_type ?? 'image/png', data: source.data },
          })
        } else if (source?.type === 'url' && typeof source.url === 'string') {
          out.push({ type: 'image', source: { type: 'url', url: source.url } })
        }
        break
      }
      case 'tool-call':
        out.push({
          type: 'tool_use',
          id: block.id ?? `toolu_${Math.random().toString(36).slice(2)}`,
          name: block.name,
          input: parseToolArguments(block.arguments ?? block.args),
        })
        break
      case 'tool-result':
        out.push({
          type: 'tool_result',
          tool_use_id: block.toolCallId ?? block.id,
          content:
            typeof block.output === 'string'
              ? block.output
              : JSON.stringify(block.output ?? block.content ?? ''),
          ...(block.isError === true ? { is_error: true } : {}),
        })
        break
      case 'thinking':
      case 'reasoning':
        /** 不向历史回放思考块：上游不接受无签名的 thinking（**刻意**丢弃，不算未知块）。 */
        break
      default:
        /** 未知块：丢弃但留痕（见函数头「丢弃必须留痕」）。 */
        onDrop?.(String(block.type ?? 'unknown'), block)
        break
    }
  }
  return out
}

/**
 * 收集一次请求里所有消息的图片引用，并经附件服务解析成请求字节。
 *
 * 这是官方 `dsh-llm-deepseek` 的同款链路：`attachments.readImageRequest(ref, target)`
 * 返回确定性的「请求版本」（`{ data, mediaType, width, height, … }`，超出 target 时
 * 由后端缩放/重编码）。解析失败的引用跳过（`convertContent` 会给出占位文本），
 * 不让一张坏图让整个请求失败。
 *
 * @param {readonly any[]} messages DSH GenerateOptions.messages
 * @param {{ resolveAttachments?: () => any, signal?: AbortSignal }} [deps]
 * @returns {Promise<Map<string, { data: Uint8Array, ref: any }>>} attachmentId → 请求字节
 */
export async function resolveImages(messages, deps = {}) {
  const attachments = deps.resolveAttachments?.()
  if (attachments === undefined || attachments === null) return new Map()
  const refs = new Map()
  for (const message of Array.isArray(messages) ? messages : []) {
    const blocks = Array.isArray(message?.content) ? message.content : []
    for (const occurrence of imageOccurrences(blocks)) {
      if (occurrence.inline !== undefined) continue
      if (!refs.has(occurrence.attachmentId)) refs.set(occurrence.attachmentId, occurrence.ref)
    }
  }
  const resolved = new Map()
  for (const [attachmentId, ref] of refs) {
    try {
      /**
       * 默认保留归一化尺寸与字节量（宿主基类 `LlmAdapter.imageRequestTarget` 的语义）；
       * 不放大也不强制缩。
       *
       * ⚠ 字段名必须是 `maxImageBytes` + `imageTargetBytes`（`dsh-attachment` 的
       * `ImageRequestTarget` 契约，`validateTarget` 用 `checkedInteger` 逐个校验）。
       * 此前写成 `maxBytes` ⇒ 宿主抛 `INVALID_ATTACHMENT_REF: Image request
       * maxImageBytes must be a positive integer`，被下面的 catch 吞掉 ⇒
       * **所有图片**都降级成占位文本（1.0.13 及之前的必现缺陷）。
       */
      const width = typeof ref.width === 'number' && ref.width > 0 ? ref.width : 1568
      const height = typeof ref.height === 'number' && ref.height > 0 ? ref.height : 1568
      const bytes = typeof ref.bytes === 'number' && ref.bytes > 0 ? ref.bytes : 4_194_304
      const target = { width, height, maxImageBytes: bytes, imageTargetBytes: bytes }
      const version = await attachments.readImageRequest(ref, target, deps.signal)
      if (version?.data instanceof Uint8Array && version.data.byteLength > 0) {
        resolved.set(attachmentId, { data: version.data, ref: version.attachment ?? ref })
      }
    } catch {
      /** 单张图解析失败只降级为占位文本，不拖垮整条请求。 */
    }
  }
  return resolved
}

/** 上游 `output_config.effort` 接受的取值（实测七档全收；见 ZCODE_FALLBACK_MODELS 注释）。 */
const EFFORT_WIRE_VALUES = new Set(['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'])

/**
 * 把宿主透传的 `reasoningEffort` 映射成上游的 wire 字段（1.0.8）。
 *
 * ## 为什么必须有（这条此前**完全缺失**）
 *
 * 宿主 `dsh-llm` 把用户选的档位放在 `GenerateOptions.reasoningEffort`
 * （`LlmReasoningEffortInfo.id` 的原值，见 `lib/types/call-config.d.ts`），
 * 并在 `resolveCallWithInfo` 里校验它必须落在模型声明的 efforts 内。
 * 而本插件的 `buildUpstreamBody` 从不读这个字段 —— 于是：
 *
 * ```
 * 用户选「max」 → 宿主校验通过（元数据里有 max）→ 上游收到没有 effort 的请求
 *              → 按上游默认档位出词
 * ```
 *
 * 即**纯静默降级**：UI 显示已切档、实际生成完全没变。修前的两处线索都对得上：
 * `AUDIT-2026-10-24.md` 的 P2-3 把它列为「待实测后修」，而提交 c8f26c5 的
 * 消息声称做了这个映射、diff 里却没有（`git log -S"output_config"` 全历史为空）。
 *
 * ## wire 形态是**上游自己给的**，不是猜的
 *
 * 目录 `builtinModels[*].reasoning.levels[key]` 就是官方客户端会发的内容：
 *
 * ```json
 * "max": { "anthropic": { "set": [ { "path": ["output_config", "effort"], "value": "max" } ] } }
 * ```
 *
 * 2026-12-05 实测 `output_config.effort` 真的改变生成（同一问题、GLM-5.4）：
 *
 * | effort | thinking | 输出 tokens |
 * |---|---|---|
 * | 不发 | 437~557 字符 | 237~323 |
 * | none / minimal | **0**（思考被关闭） | 26~89 |
 * | medium | 0~243 | 129~169 |
 * | max | 384~578 | 223~228 |
 *
 * ⇒ 形态正确，且 `none` / `minimal` 确实关思考。
 *
 * ⚠ **只发 `output_config.effort`，不要再加 `thinking: {type:'disabled'}` 之类的
 * 兄弟字段**：实测那会被上游 `1210` 拒（c8f26c5 的消息里也记了这一点）。
 * ⚠ 未知档位**一律不发**（宁可让上游用自己的默认，也不要把脏值透到 wire ——
 * 该字段进 body，脏值可能触发风控）。
 *
 * @param {unknown} effort 宿主传入的 `GenerateOptions.reasoningEffort`
 * @returns {Record<string, unknown>} 要并进 body 的片段（effort 不合法时为空对象）
 */
export function effortWireFields(effort) {
  if (typeof effort !== 'string') return {}
  const value = effort.trim().toLowerCase()
  if (value.length === 0 || !EFFORT_WIRE_VALUES.has(value)) return {}
  return { output_config: { effort: value } }
}

/**
 * 把 DSH 的 `GenerateOptions` 组装成上游请求体（**纯函数**）。
 *
 * @param {{
 *   options: any,
 *   cwd?: string,
 *   provider?: string,
 *   now?: Date,
 *   maxTokens?: number,
 *   supportsImages?: boolean,
 *   resolvedImages?: Map<string, { data: Uint8Array, ref: any }>,
 *   onDrop?: (type: string) => void,
 * }} input
 *   `onDrop` 收到的是**去重后**的未知块类型（同一请求里同样的类型只报一次）。
 * @returns {Record<string, unknown>}
 */
export function buildUpstreamBody(input) {
  const options = input.options
  const model = options.model
  const callerBlocks = normalizeSystem(options.system)
  const callerText = callerBlocks.map((block) => block.text).join('\n\n')
  /**
   * 未知块去重（0.10.0 审计 P6）：一次请求可能带几十条同一类型的未知块，
   * 逐条 warn 会把日志刷穿，反而看不出「到底是哪一类被丢了」。
   */
  const dropped = new Set()
  const onDrop = typeof input.onDrop === 'function'
    ? (type) => {
      if (dropped.has(type)) return
      dropped.add(type)
      input.onDrop(type)
    }
    : undefined

  const messages = (Array.isArray(options.messages) ? options.messages : [])
    .filter((message) => message?.role !== 'system')
    .map((message) => ({
      role: message.role === 'assistant' ? 'assistant' : 'user',
      content: convertContent(message.content, {
        supportsImages: input.supportsImages,
        resolvedImages: input.resolvedImages,
        onDrop,
      }),
    }))
    .filter((message) => message.content.length > 0)

  const body = {
    model,
    max_tokens: input.maxTokens ?? 32_768,
    stream: true,
    system: buildZcodeSystemBlocks(callerText.length > 0 ? callerText : undefined, {
      cwd: input.cwd ?? '.',
      provider: input.provider ?? 'zcode',
      model,
    }),
    messages: withContextPrefix(messages, input.now ?? new Date()),
  }

  const tools = convertTools(options.tools)
  if (tools.length > 0) body.tools = tools
  if (typeof options.temperature === 'number') body.temperature = options.temperature
  /**
   * 思考档位（1.0.8）：用户选的档位此前**永远到不了上游**（见 `effortWireFields`）。
   * 未知 / 缺省档位不写这个字段 —— 让上游用自己的默认，而不是猜一个值。
   */
  Object.assign(body, effortWireFields(options.reasoningEffort))
  /** issue #7：上游 system 块数硬上限 3，出口兜底裁剪。 */
  body.system = clampSystemBlocks(body.system)
  return body
}
