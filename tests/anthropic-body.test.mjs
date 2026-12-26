import test from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'

import {
  OFFICIAL_CLI_PREFIX,
  OFFICIAL_STABLE_SECTIONS,
  buildUpstreamBody,
  buildZcodeSystemBlocks,
  clampSystemBlocks,
  convertContent,
  convertTools,
  effortWireFields,
  imageBlockFromAttachment,
  imageOccurrences,
  resolveImages,
  withContextPrefix,
} from '../lib/anthropic-body.js'

const userMessage = (text) => ({ role: 'user', content: [{ type: 'text', text }] })

test('身份块必须打头；尾块合并 stable / Environment / caller（issue #7 的 2 块结构）', () => {
  const blocks = buildZcodeSystemBlocks('CALLER SYSTEM', { cwd: 'C:/w' })
  /** 上游 system 数组硬上限 3 块（issue #7）：宿主 fetch 链上的第三方包装器
   * （billion-context 等）可能在 #fetchImpl 之后追加自己的 system —— 这里只发
   * 2 块，给包装器留 1 块余量。 */
  assert.equal(blocks.length, 2)
  assert.equal(blocks[0].text, OFFICIAL_CLI_PREFIX)
  assert.equal(blocks[0].cache_control, undefined, 'cache_control 只在最后一块')
  assert.ok(blocks[1].text.includes(OFFICIAL_STABLE_SECTIONS.join('\n\n')), 'stable 段进尾块')
  assert.match(blocks[1].text, /# Environment/, 'Environment 段进尾块')
  assert.ok(blocks[1].text.endsWith('CALLER SYSTEM'), 'caller system 仍在最后')
  assert.equal(blocks[1].cache_control.type, 'ephemeral')
})

test('无调用方 system 时同样是 2 块，尾块以 Environment 收尾', () => {
  const blocks = buildZcodeSystemBlocks(undefined, { cwd: 'C:/w' })
  assert.equal(blocks.length, 2)
  assert.equal(blocks[0].text, OFFICIAL_CLI_PREFIX)
  assert.match(blocks[1].text, /# Environment/)
})

test('只在最后一块打 cache_control（单请求最多 4 个断点）', () => {
  const blocks = buildZcodeSystemBlocks('x', { cwd: '.' })
  const withCache = blocks.filter((block) => block.cache_control !== undefined)
  assert.equal(withCache.length, 1)
  assert.equal(blocks[blocks.length - 1].cache_control.type, 'ephemeral')
})

test('clampSystemBlocks: ≤3 块原样返回（同引用，零拷贝热路径）', () => {
  const three = [
    { type: 'text', text: 'a' },
    { type: 'text', text: 'b', cache_control: { type: 'ephemeral' } },
    { type: 'text', text: 'c' },
  ]
  assert.equal(clampSystemBlocks(three), three)
  assert.equal(clampSystemBlocks(undefined), undefined)
})

test('clampSystemBlocks: 4 块裁到 3 块，溢出并入最后一块且保留 cache_control（issue #7）', () => {
  const blocks = clampSystemBlocks([
    { type: 'text', text: 'cliPrefix' },
    { type: 'text', text: 'stable' },
    { type: 'text', text: 'env' },
    { type: 'text', text: 'caller', cache_control: { type: 'ephemeral' } },
  ])
  assert.equal(blocks.length, 3)
  assert.deepEqual(blocks.map((block) => block.text), ['cliPrefix', 'stable', 'env\n\ncaller'])
  assert.deepEqual(blocks[2].cache_control, { type: 'ephemeral' }, '断点跟最后一块走')
})

test('clampSystemBlocks: 任意多的溢出块都并入最后一块', () => {
  const blocks = clampSystemBlocks(
    Array.from({ length: 6 }, (_, index) => ({ type: 'text', text: `b${index}` })),
  )
  assert.equal(blocks.length, 3)
  assert.equal(blocks[2].text, 'b2\n\nb3\n\nb4\n\nb5')
})

test('首轮 user 消息插入日期块，且幂等', () => {
  const once = withContextPrefix([userMessage('hi')], new Date(2026, 9, 23))
  const first = once[0].content[0]
  assert.match(first.text, /^<system-reminder>/)
  assert.match(first.text, /Today's date is 2026-10-23\./)
  assert.equal(once[0].content[1].text, 'hi')

  const twice = withContextPrefix(once, new Date(2026, 9, 24))
  assert.equal(twice[0].content.length, 2, '已带日期块的消息不得重复插入')
})

test('日期块只进第一条 user 消息（纯文本 content 会被转成块数组）', () => {
  const messages = withContextPrefix(
    [
      { role: 'user', content: 'hello' },
      { role: 'assistant', content: 'world' },
    ],
    new Date(2026, 9, 23),
  )
  assert.ok(Array.isArray(messages[0].content))
  assert.match(messages[0].content[0].text, /system-reminder/)
  assert.equal(messages[1].content, 'world')
})

test('convertTools: 只在最后一个 tool 打断点，并剥掉 $schema / additionalProperties', () => {
  const tools = convertTools([
    { name: 'a', description: 'A', parameters: { type: 'object', properties: {}, $schema: 'x', additionalProperties: false } },
    { name: 'b', parameters: { type: 'object', properties: {} } },
    { name: 'no-schema' },
  ])
  assert.equal(tools.length, 2, '缺 parameters 的工具被跳过')
  assert.equal(tools[0].cache_control, undefined)
  assert.deepEqual(tools[1].cache_control, { type: 'ephemeral' })
  assert.equal(tools[0].input_schema.$schema, undefined)
  assert.equal(tools[0].input_schema.additionalProperties, undefined)
})

test('buildUpstreamBody: DSH 工具调用/结果翻成 Anthropic 块', () => {
  const body = buildUpstreamBody({
    options: {
      model: 'GLM-5.3-Flash',
      system: [{ type: 'text', text: 'SYS' }],
      maxTokens: 1000,
      messages: [
        { role: 'user', content: [{ type: 'text', text: 'list files' }] },
        {
          role: 'assistant',
          content: [{ type: 'tool-call', id: 'call_1', name: 'pwsh', arguments: { cmd: 'ls' } }],
        },
        { role: 'user', content: [{ type: 'tool-result', toolCallId: 'call_1', output: 'a.txt' }] },
      ],
      tools: [{ name: 'pwsh', parameters: { type: 'object', properties: {} } }],
      temperature: 0.2,
    },
    cwd: 'C:/w',
    maxTokens: 1000,
  })

  assert.equal(body.model, 'GLM-5.3-Flash')
  assert.equal(body.stream, true)
  assert.equal(body.max_tokens, 1000)
  assert.equal(body.temperature, 0.2)
  assert.equal(body.messages[0].role, 'user')
  assert.match(body.messages[0].content[0].text, /system-reminder/)

  const assistant = body.messages[1]
  const toolUse = assistant.content.find((block) => block.type === 'tool_use')
  assert.equal(toolUse.id, 'call_1')
  assert.equal(toolUse.name, 'pwsh')
  assert.deepEqual(toolUse.input, { cmd: 'ls' })

  const toolResult = body.messages[2].content.find((block) => block.type === 'tool_result')
  assert.equal(toolResult.tool_use_id, 'call_1')
  assert.equal(toolResult.content, 'a.txt')

  assert.equal(body.tools[0].cache_control.type, 'ephemeral')
})

test('buildUpstreamBody: 回放宿主保存的 JSON 字符串工具参数时，tool_use.input 必须是对象', () => {
  const body = buildUpstreamBody({
    options: {
      model: 'GLM-5.3-Flash',
      messages: [
        userMessage('运行命令'),
        { role: 'assistant', content: [{
          type: 'tool-call', id: 'call_pwsh', name: 'pwsh',
          arguments: '{"description":"列出文件","command":"Get-ChildItem","options":{"cwd":"C:/w"}}',
        }] },
      ],
    },
    now: new Date(2026, 9, 24),
  })
  assert.deepEqual(body.messages[1].content[0].input, {
    description: '列出文件', command: 'Get-ChildItem', options: { cwd: 'C:/w' },
  })
})

test('buildUpstreamBody: 不向历史回放思考块', () => {
  const body = buildUpstreamBody({
    options: {
      model: 'GLM-5.3',
      messages: [
        userMessage('hi'),
        { role: 'assistant', content: [{ type: 'reasoning', text: 'thinking…' }, { type: 'text', text: 'ok' }] },
      ],
    },
  })
  const assistant = body.messages[1]
  assert.deepEqual(assistant.content.map((block) => block.type), ['text'])
})

test('buildUpstreamBody: 不支持图片的模型收到占位文本', () => {
  const body = buildUpstreamBody({
    options: {
      model: 'GLM-5.3',
      messages: [
        {
          role: 'user',
          content: [
            { type: 'text', text: 'see' },
            { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAAA' } },
          ],
        },
      ],
    },
    supportsImages: false,
  })
  const blocks = body.messages[0].content
  assert.equal(blocks.some((block) => block.type === 'image'), false)
  assert.match(blocks.map((block) => block.text).join('|'), /image omitted/)
})

// ---------------------------------------------------------------------------
// 图片输入：宿主 ImageBlock（持久引用）→ 附件服务字节 → Anthropic base64 块。
// 宿主契约：`dsh-llm` 的 ImageBlock 是 `{ type:'image', attachment: ref }`，
// ref = `{ attachmentId:'sha256:<hex>', mediaType, width, height, bytes, name? }`
// （attachment-local 实测）。此前 convertContent 只认 base64 形态，
// 引用块被静默丢弃 —— 用户发图但上游什么都没收到。
// ---------------------------------------------------------------------------

const PNG_REF = {
  attachmentId: 'sha256:abcd1234ef567890',
  mediaType: 'image/png',
  width: 64,
  height: 32,
  bytes: 100,
}

const FAKE_BYTES = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10])

test('imageOccurrences: 识别宿主持久引用与内联 base64 两种形态', () => {
  const blocks = [
    { type: 'text', text: 'see' },
    { type: 'image', attachment: PNG_REF },
    { type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: 'QQ==' } },
    { type: 'file', attachment: { attachmentId: 'sha256:file' } },
  ]
  const found = imageOccurrences(blocks)
  assert.equal(found.length, 2)
  assert.equal(found[0].attachmentId, PNG_REF.attachmentId)
  assert.deepEqual(found[0].ref, PNG_REF)
  assert.equal(found[1].attachmentId, 'inline:2')
  assert.equal(found[1].inline.mediaType, 'image/jpeg')
})

test('imageBlockFromAttachment: 字节编码为 Anthropic base64 块', () => {
  const block = imageBlockFromAttachment(PNG_REF, FAKE_BYTES)
  assert.equal(block.type, 'image')
  assert.equal(block.source.type, 'base64')
  assert.equal(block.source.media_type, 'image/png')
  assert.equal(Buffer.from(block.source.data, 'base64').compare(Buffer.from(FAKE_BYTES)), 0)
})

test('convertContent: 持久引用 + 已解析字节 → base64 image 块', () => {
  const blocks = convertContent(
    [
      { type: 'text', text: 'look' },
      { type: 'image', attachment: PNG_REF },
    ],
    { resolvedImages: new Map([[PNG_REF.attachmentId, { data: FAKE_BYTES, ref: PNG_REF }]]) },
  )
  assert.equal(blocks[0].type, 'text')
  assert.equal(blocks[1].type, 'image')
  assert.equal(blocks[1].source.type, 'base64')
  assert.equal(blocks[1].source.media_type, 'image/png')
})

test('convertContent: 引用解析失败 → 占位文本（不再静默丢弃）', () => {
  const blocks = convertContent([{ type: 'image', attachment: PNG_REF }], { resolvedImages: new Map() })
  assert.equal(blocks.length, 1)
  assert.equal(blocks[0].type, 'text')
  assert.match(blocks[0].text, /image omitted/)
})

test('resolveImages: 经附件服务 readImageRequest 解析引用字节', async () => {
  const calls = []
  const attachments = {
    async readImageRequest(ref, target, signal) {
      calls.push({ ref, target, signal })
      return { attachment: ref, data: FAKE_BYTES, mediaType: 'image/png', width: 64, height: 32, bytes: 8 }
    },
  }
  const resolved = await resolveImages(
    [
      {
        role: 'user',
        content: [{ type: 'text', text: 'hi' }, { type: 'image', attachment: PNG_REF }],
      },
    ],
    { resolveAttachments: () => attachments },
  )
  assert.equal(calls.length, 1)
  assert.equal(calls[0].ref.attachmentId, PNG_REF.attachmentId)
  assert.equal(calls[0].target.width, 64)
  assert.equal(calls[0].target.height, 32)
  assert.equal(resolved.get(PNG_REF.attachmentId).data, FAKE_BYTES)
})

test('resolveImages: 附件服务缺席 → 空 Map（图片降级占位）', async () => {
  const resolved = await resolveImages([{ role: 'user', content: [{ type: 'image', attachment: PNG_REF }] }], {})
  assert.equal(resolved.size, 0)
})

test('resolveImages: 单张解析失败不影响其余图片', async () => {
  const badRef = { ...PNG_REF, attachmentId: 'sha256:badbadbadbadbad' }
  const attachments = {
    async readImageRequest(ref) {
      if (ref.attachmentId === badRef.attachmentId) throw new Error('boom')
      return { attachment: ref, data: FAKE_BYTES }
    },
  }
  const resolved = await resolveImages(
    [
      {
        role: 'user',
        content: [{ type: 'image', attachment: PNG_REF }, { type: 'image', attachment: badRef }],
      },
    ],
    { resolveAttachments: () => attachments },
  )
  assert.equal(resolved.size, 1)
  assert.ok(resolved.has(PNG_REF.attachmentId))
  assert.ok(!resolved.has(badRef.attachmentId))
})

/**
 * 按 `dsh-attachment` 的 `ImageRequestTarget` 契约**严格校验** target 的假附件服务。
 *
 * 上面的用例用的假服务来者不拒，所以 1.0.13 的字段名错误（`maxBytes` 代替
 * `maxImageBytes` / `imageTargetBytes`）在测试里完全测不出来，线上则**所有图片**
 * 都被 `INVALID_ATTACHMENT_REF` 拒绝后静默降级成占位文本。
 */
function strictAttachments() {
  return {
    async readImageRequest(ref, target) {
      for (const key of ['width', 'height', 'maxImageBytes', 'imageTargetBytes']) {
        assert.ok(
          Number.isInteger(target[key]) && target[key] > 0,
          `target.${key} 必须是正整数（ImageRequestTarget 契约），实际为 ${JSON.stringify(target[key])}`,
        )
      }
      return { attachment: ref, data: FAKE_BYTES, mediaType: 'image/png', width: 64, height: 32, bytes: 8 }
    },
  }
}

test('resolveImages: target 满足宿主 ImageRequestTarget 契约（严格校验）', async () => {
  const resolved = await resolveImages([{ role: 'user', content: [{ type: 'image', attachment: PNG_REF }] }], {
    resolveAttachments: () => strictAttachments(),
  })
  assert.ok(resolved.has(PNG_REF.attachmentId), '字段名合规时图片必须被成功解析')
})

test('resolveImages: target 逐字段对照宿主真实的 validateTarget', async (t) => {
  /**
   * 直接拿已安装宿主里**真实**的校验逻辑来验，而不是再手写一份副本
   * （手写副本正是这个缺陷漏网的原因）。
   *
   * `validateTarget` 是宿主的模块私有函数，只能走公开的 `readRequestImageFile`
   * 间接验：它**第一步**就是 `validateTarget`，之后才解码图片。所以传一个形状合法、
   * 但字节不是真 PNG 的假附件 ——
   *   · target 合法 ⇒ 越过校验，死在解码：`INVALID_IMAGE`
   *   · target 非法 ⇒ 当场被拒：`INVALID_ATTACHMENT_REF: Image request …`
   * 两种失败码不同，据此判断 target 是否被真实校验接受。
   * 找不到已安装的宿主时跳过（如 CI），不算失败。
   */
  const hostRead = await importHostReadRequestImageFile()
  if (hostRead === undefined) return t.skip('未找到已安装的 DSH 宿主，跳过')
  const seen = []
  const attachments = {
    async readImageRequest(ref, target) {
      seen.push(target)
      return { attachment: ref, data: FAKE_BYTES, mediaType: 'image/png', width: 64, height: 32, bytes: 8 }
    },
  }
  await resolveImages([{ role: 'user', content: [{ type: 'image', attachment: PNG_REF }] }], {
    resolveAttachments: () => attachments,
  })
  assert.equal(seen.length, 1)
  const target = seen[0]

  /** 形状合法但字节不是真 PNG 的假附件：越过 target 校验后必然死在图片解码。 */
  const ghost = {
    ref: { attachmentId: `sha256:${'0'.repeat(64)}`, mediaType: 'image/png', width: 8, height: 8, bytes: FAKE_BYTES.byteLength },
    data: FAKE_BYTES,
    mediaType: 'image/png',
    width: 8,
    height: 8,
    hasAlpha: false,
  }
  /** 把 target 交给真实宿主，返回它最终失败在哪个错误码上。 */
  const failCode = async (probe) => {
    try {
      await hostRead('/nonexistent-dir-for-validation', ghost, probe, {})
      return 'RESOLVED'
    } catch (e) {
      return e.code ?? '(no code)'
    }
  }

  /** ① 判据自证：合法形状越过校验（死在解码），1.0.13 的 bug 形状当场被拒。 */
  assert.equal(
    await failCode({ width: 8, height: 8, maxImageBytes: 8, imageTargetBytes: 8 }),
    'INVALID_IMAGE',
    '判据失效：合法 target 本应越过校验并死在图片解码',
  )
  assert.equal(
    await failCode({ width: 8, height: 8, maxBytes: 8 }),
    'INVALID_ATTACHMENT_REF',
    '判据失效：旧的 maxBytes 形状本应被宿主校验拒绝',
  )

  /** ② 本插件传出的 target 必须被真实校验接受，且保留归一化字节数（不缩放语义）。 */
  assert.equal(await failCode(target), 'INVALID_IMAGE', `宿主 validateTarget 拒绝了本插件的 target：${JSON.stringify(target)}`)
  assert.equal(target.maxImageBytes, PNG_REF.bytes, '字节上限保留归一化后的字节数（不缩放语义）')
  assert.equal(target.imageTargetBytes, PNG_REF.bytes, '目标字节数与上限相同（不强制压缩）')
})

/**
 * 从已安装的 DSH 里取公开导出的 `readRequestImageFile`。
 *
 * 不依赖环境变量：从本文件的位置逐级向上找 `@deepseek-ai/dsh-attachment-local`
 * （插件装在 `<DSH 安装目录>/node_modules/` 或 `<DSH_HOME>/profiles/<profile>/node_modules/` 下，
 * 后者的祖先链上就是宿主的 `node_modules`）。
 */
async function importHostReadRequestImageFile() {
  const require = createRequire(import.meta.url)
  let entry
  try {
    // 直接解析包入口（走宿主自己的 exports/main），不猜 lib/index.js 的内部布局。
    entry = require.resolve('@deepseek-ai/dsh-attachment-local')
  } catch (e) {
    // 只有「没装宿主」才允许 skip（如 CI）；其余解析错误说明宿主在但形状变了，
    // 必须让测试响亮失败，不能静默 skip 把守卫关掉还无人察觉。
    if (e?.code === 'MODULE_NOT_FOUND' || e?.code === 'ERR_MODULE_NOT_FOUND') return undefined
    throw e
  }
  const mod = await import(pathToFileURL(entry).href)
  const read = mod.readRequestImageFile
  if (typeof read !== 'function') {
    throw new Error('已安装的 @deepseek-ai/dsh-attachment-local 未导出 readRequestImageFile，宿主契约可能已变更')
  }
  return read
}

test('buildUpstreamBody: 宿主引用图片端到端进入上游请求体', () => {
  const body = buildUpstreamBody({
    options: {
      model: 'GLM-5.3-Flash',
      messages: [
        {
          role: 'user',
          content: [
            { type: 'text', text: '这张图里有什么？' },
            { type: 'image', attachment: PNG_REF },
          ],
        },
      ],
    },
    supportsImages: true,
    resolvedImages: new Map([[PNG_REF.attachmentId, { data: FAKE_BYTES, ref: PNG_REF }]]),
  })
  const content = body.messages[0].content
  assert.deepEqual(
    content.map((block) => block.type),
    ['text', 'text', 'image'],
    '图片必须以 image 块进入上游请求（此前被静默丢弃）；首位是日期块',
  )
  assert.equal(content[2].source.type, 'base64')
  assert.equal(content[2].source.media_type, 'image/png')
})

/**
 * 思考档位必须真的到达上游（1.0.8）。
 *
 * 修复前 `buildUpstreamBody` **完全不读** `options.reasoningEffort`：宿主校验
 * 通过（元数据声明了 efforts）、UI 显示已切档，但请求体里没有 effort ——
 * 上游按默认出词，属**纯静默降级**。`AUDIT-2026-10-24.md` 的 P2-3 记了它，
 * 提交 c8f26c5 的消息声称修了，但 `git log -S"output_config"` 全历史为空。
 *
 * wire 形态取自上游目录自己下发的模板：
 * `reasoning.levels[key].anthropic.set = [{ path:["output_config","effort"], value:"<level>" }]`
 */
test('reasoningEffort → output_config.effort（上游目录给的 wire 模板）', () => {
  assert.deepEqual(effortWireFields('max'), { output_config: { effort: 'max' } })
  assert.deepEqual(effortWireFields('low'), { output_config: { effort: 'low' } })
  /** 大小写 / 空白归一（宿主给的是 brand 过的 id，不该有脏值，但别信输入）。 */
  assert.deepEqual(effortWireFields('  MAX '), { output_config: { effort: 'max' } })

  /** 七档全部接受（GLM-5.4 实测七档全收）。 */
  for (const level of ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']) {
    assert.deepEqual(effortWireFields(level), { output_config: { effort: level } }, level)
  }

  /** 未知 / 脏 / 缺省档位一律**不发**：宁可让上游用默认，也不把脏值透到 wire。 */
  for (const bad of [undefined, null, '', '   ', 'ultra', 'max; drop', 42, {}, [], true]) {
    assert.deepEqual(effortWireFields(bad), {}, JSON.stringify(bad))
  }
})

test('buildUpstreamBody: 用户选的档位进 body，未选则完全不带该字段', () => {
  const withEffort = buildUpstreamBody({
    options: { model: 'GLM-5.4', messages: [userMessage('hi')], reasoningEffort: 'max' },
    maxTokens: 100,
  })
  assert.deepEqual(withEffort.output_config, { effort: 'max' })
  /** 模型名必须是宿主传来的那个（别被 effort 逻辑带跑）。 */
  assert.equal(withEffort.model, 'GLM-5.4')

  /** 未选档位 → body 里不该出现 output_config（上游用自己的默认）。 */
  const without = buildUpstreamBody({ options: { model: 'GLM-5.4', messages: [userMessage('hi')] }, maxTokens: 100 })
  assert.equal('output_config' in without, false)

  /**
   * ⚠ 不要再加 `thinking` 兄弟字段：实测上游 `1210` 拒
   * （`thinking: {type:'disabled'}` 之类）。这里钉住「只带 output_config」。
   */
  assert.equal('thinking' in withEffort, false)
  assert.equal('reasoning_effort' in withEffort, false)
})
