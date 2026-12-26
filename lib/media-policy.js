import { createHash } from 'node:crypto'
import { createMediaCodec, sniffMime } from './media-codec.js'
import { DEFAULT_MEDIA_MODE, MEDIA_CHOICES, mediaError } from './media-settings.js'

const OFFICIAL_BYTES = 40 * 1024 * 1024
const INVALID = () => mediaError('INVALID_IMAGE_DATA', 400, '图片格式或编码无效')
const supported = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif'])

function validate(source) {
  if (source?.type === 'url') {
    if (typeof source.url !== 'string' || !/^https?:\/\//i.test(source.url) || !URL.canParse(source.url)) throw INVALID()
    return
  }
  const data = source?.data
  if (source?.type !== 'base64' || !supported.has(source.media_type) ||
      typeof data !== 'string' || !data.length || data.length % 4 || /[^A-Za-z0-9+/]/.test(data.slice(0, -2)) ||
      !/^(?:[A-Za-z0-9+/]{2}|[A-Za-z0-9+/]=|==)$/.test(data.slice(-2)) ||
      Buffer.from(data.slice(-4), 'base64').toString('base64') !== data.slice(-4) ||
      sniffMime(Buffer.from(data.slice(0, 16), 'base64')) !== source.media_type) throw INVALID()
}

// 只修改本次构造的 Anthropic 请求副本。最近一条真实用户消息优先，其余按新到旧保留。
export function projectOfficial(items, latest, limit = OFFICIAL_BYTES) {
  let remaining = limit
  const cost = item => {
    const s = item.block.source
    return s.type === 'url' ? Buffer.byteLength(s.url) : s.data.length + Buffer.byteLength('data:' + s.media_type + ';base64,')
  }
  for (const item of items) if (item.index === latest) remaining -= cost(item)
  if (remaining < 0) throw mediaError('MEDIA_CURRENT_TOO_LARGE', 413, '当前附件超过官方策略的媒体预算')
  for (let i = items.length - 1; i >= 0; i--) {
    const item = items[i]
    if (item.index === latest) continue
    const bytes = cost(item)
    if (bytes <= remaining) remaining -= bytes
    else item.content[item.pos] = { type: 'text', text: '[Image omitted from this request due to the media budget.]' }
  }
}

export function createMediaPolicy({ getMode = () => DEFAULT_MEDIA_MODE, prompts, encode = createMediaCodec() } = {}) {
  // 只记会话内的图片摘要与选择，不持久化内容，也不让一次选择跨会话生效。
  const decisions = new Map()
  return async function prepare(body, request) {
    const items = []
    let latest = -1
    for (const [index, message] of body.messages.entries()) {
      const content = message.content
      if (message.role === 'user' && !content.some(b => b.type === 'tool_result')) latest = index
      for (const [pos, block] of content.entries()) {
        if (block.type !== 'image') continue
        validate(block.source)
        items.push({ block, index, pos, content })
      }
    }
    if (!items.length) return
    let mode = getMode()
    const session = request.options.sessionId
    const interactive = mode === 'ask' && !request.mediaHttp
    if (mode === 'ask' && request.mediaHttp) {
      mode = request.mediaModeOverride
      if (!MEDIA_CHOICES.includes(mode)) throw mediaError('MEDIA_CHOICE_REQUIRED', 400, '请通过 media_mode 指定本次图片处理方式')
    }
    if (interactive) {
      const current = items.filter(i => i.index === latest && i.block.source.type === 'base64')
      const followup = latest < body.messages.length - 1 || request.options.purpose !== undefined
      for (const item of items) {
        if (item.block.source.type === 'url') continue
        item.key = createHash('sha256').update(session ?? '').update(':' + item.index + ':' + item.pos + ':').update(item.block.source.data).digest('hex')
      }
      if (current.length && !followup) {
        if (!prompts) throw mediaError('MEDIA_CHOICE_REQUIRED', 400, '没有可用的图片选择界面')
        const bytes = current.reduce((sum, i) => sum + Buffer.byteLength(i.block.source.data, 'base64'), 0)
        mode = await prompts.ask(current.length, bytes, request.signal)
        for (const item of current) {
          if (session) decisions.set(item.key, mode)
          if (decisions.size > 256) decisions.delete(decisions.keys().next().value)
        }
      } else mode = decisions.get(current[0]?.key) ?? 'original'
    }
    for (const item of items) {
      request.signal?.throwIfAborted()
      const source = item.block.source
      if (source.type !== 'base64') continue
      const selected = interactive && mode !== 'official' && item.index !== latest ? decisions.get(item.key) ?? 'original' : mode
      if (selected === 'original') continue
      try {
        item.block.source = await encode(source, selected, request.signal)
        request.signal?.throwIfAborted()
      } catch (error) {
        if (request.signal?.aborted) throw mediaError('ABORTED', 409, '请求已取消')
        if (error?.code === 'MEDIA_ANIMATION_UNSUPPORTED') throw mediaError(error.code, 400, '该模式无法处理动画图片，请选择原样或无损压缩')
        if (error?.code === 'MEDIA_CODEC_UNAVAILABLE') throw mediaError(error.code, 503, '图片编码服务不可用')
        if (error?.code === 'MEDIA_QUEUE_FULL') throw mediaError('MEDIA_BUSY', 503, '图片处理队列已满')
        if (error?.code === 'MEDIA_PIXEL_LIMIT' || error?.code === 'MEDIA_OFFICIAL_LIMIT') throw mediaError('MEDIA_CURRENT_TOO_LARGE', 413, '图片超过处理预算')
        throw INVALID()
      }
    }
    if (mode === 'official') projectOfficial(items, latest)
  }
}
