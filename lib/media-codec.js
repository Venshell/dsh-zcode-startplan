import { createHash } from 'node:crypto'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)

const MAX_INPUT_BYTES = 48 * 1024 * 1024
const MAX_PIXELS = 40_000_000
const OFFICIAL_MAX_EDGE = 2000
const OFFICIAL_MAX_BYTES = Math.floor(3.75 * 1024 * 1024)
const CACHE_BYTES = 16 * 1024 * 1024
const CACHE_LIMIT = 32
const MAX_WAITING = 32

export function createMediaCodec({ sharp: suppliedSharp, cacheEntries = CACHE_LIMIT, concurrency = 2 } = {}) {
  let sharpPromise
  const cache = new Map()
  let cacheSize = 0
  const inFlight = new Map()
  let active = 0
  const waiting = []
  const getSharp = async () => {
    if (suppliedSharp) return suppliedSharp
    sharpPromise ??= Promise.resolve().then(() => require('sharp')).catch((error) => { throw codecError('MEDIA_CODEC_UNAVAILABLE', `Sharp 不可用: ${error.message}`) })
    return sharpPromise
  }

  return async function encode(source, mode, signal) {
    if (!source || source.type !== 'base64' || typeof source.data !== 'string' || typeof source.media_type !== 'string') throw codecError('MEDIA_INPUT_INVALID', '图片必须是 Anthropic base64 内容')
    if (!['lossless', 'lossy', 'official'].includes(mode)) throw codecError('MEDIA_MODE_INVALID', '未知图片编码模式')
    if (signal?.aborted) throw abortError()
    const input = Buffer.from(source.data, 'base64')
    if (input.length === 0 || input.length > MAX_INPUT_BYTES || input.toString('base64').replace(/=+$/, '') !== source.data.replace(/=+$/, '')) throw codecError('MEDIA_INPUT_INVALID', '图片数据无效或超过 48 MiB')
    const declared = sniffMime(input)
    if (!declared || declared !== source.media_type.toLowerCase()) throw codecError('MEDIA_MIME_MISMATCH', '图片声明 MIME 与实际文件格式不一致')
    const key = `${mode}:${createHash('sha256').update(input).digest('hex')}`
    if (cache.has(key)) { const hit = cache.get(key); cache.delete(key); cache.set(key, hit); return hit.result }
    if (inFlight.has(key)) return inFlight.get(key)
    const task = withSlot(async () => {
      if (signal?.aborted) throw abortError()
      let sharp
      try { sharp = await getSharp() } catch (error) {
        if (mode === 'lossless' && error.code === 'MEDIA_CODEC_UNAVAILABLE') { process.emitWarning(error.message, { code: 'MEDIA_CODEC_FALLBACK' }); return source }
        throw error
      }
      let image
      try { image = sharp(input, { limitInputPixels: false, animated: true, failOn: 'error' }) }
      catch (error) { throw codecError('MEDIA_DECODE_FAILED', `无法解码图片: ${error.message}`) }
      const metadata = await image.metadata().catch((error) => { throw codecError('MEDIA_DECODE_FAILED', `无法读取图片: ${error.message}`) })
      if ((metadata.pages ?? 1) > 1) {
        if (mode === 'lossless') return source
        throw codecError('MEDIA_ANIMATION_UNSUPPORTED', '不支持动画图片，避免编码时静默丢帧')
      }
      if (!metadata.width || !metadata.height) throw codecError('MEDIA_DECODE_FAILED', '图片尺寸无效')
      if (metadata.width * metadata.height > MAX_PIXELS) {
        if (mode === 'lossless') return source
        throw codecError('MEDIA_PIXEL_LIMIT', '图片尺寸超过 4000 万像素')
      }
      let result
      if (mode === 'lossless') {
        if (metadata.format !== 'png' || metadata.depth !== 'uchar' || metadata.hasProfile || metadata.hasExif) return source
        const pipeline = sharp(input, { limitInputPixels: MAX_PIXELS, failOn: 'error' }).png({ compressionLevel: 9, palette: false })
        const data = await pipeline.toBuffer()
        result = { type: 'base64', media_type: 'image/png', data: data.toString('base64') }
        if (data.length >= input.length) result = source
      } else {
        if (mode === 'official' && Math.max(metadata.width, metadata.height) <= OFFICIAL_MAX_EDGE && input.length <= OFFICIAL_MAX_BYTES) return source
        const edge = mode === 'official' ? OFFICIAL_MAX_EDGE : 2560
        const pipeline = sharp(input, { limitInputPixels: MAX_PIXELS, failOn: 'error' }).rotate().resize({ width: edge, height: edge, fit: 'inside', withoutEnlargement: true }).webp({ quality: mode === 'official' ? 78 : 82, effort: 4 })
        let data = await pipeline.toBuffer()
        if (mode === 'official' && data.length > OFFICIAL_MAX_BYTES) {
          for (const quality of [68, 58, 48, 38, 28]) {
            data = await sharp(input, { limitInputPixels: MAX_PIXELS, failOn: 'error' }).rotate().resize({ width: edge, height: edge, fit: 'inside', withoutEnlargement: true }).webp({ quality, effort: 6 }).toBuffer()
            if (data.length <= OFFICIAL_MAX_BYTES) break
          }
        }
        if (mode === 'official' && data.length > OFFICIAL_MAX_BYTES) throw codecError('MEDIA_OFFICIAL_LIMIT', `图片无法压至官方上限 ${OFFICIAL_MAX_BYTES} 字节`)
        result = { type: 'base64', media_type: 'image/webp', data: data.toString('base64') }
      }
      const resultBytes = Buffer.byteLength(result.data, 'base64')
      if (cacheEntries > 0 && resultBytes <= CACHE_BYTES) {
        cache.set(key, { result, bytes: resultBytes }); cacheSize += resultBytes
        while (cache.size > cacheEntries || cacheSize > CACHE_BYTES) { const oldest = cache.keys().next().value; cacheSize -= cache.get(oldest).bytes; cache.delete(oldest) }
      }
      return result
    }).finally(() => inFlight.delete(key))
    inFlight.set(key, task)
    return task
  }

  function withSlot(fn) {
    return new Promise((resolve, reject) => {
      const run = () => { active++; Promise.resolve().then(fn).then(resolve, reject).finally(() => { active--; waiting.shift()?.() }) }
      if (active < Math.max(1, concurrency)) run(); else if (waiting.length < MAX_WAITING) waiting.push(run); else reject(codecError('MEDIA_QUEUE_FULL', '图片编码队列已满'))
    })
  }
}

function sniffMime(bytes) {
  if (bytes.length >= 8 && bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) return 'image/png'
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[bytes.length - 2] === 0xff && bytes[bytes.length - 1] === 0xd9) return 'image/jpeg'
  if (bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP') return 'image/webp'
  if (bytes.toString('ascii', 0, 3) === 'GIF') return 'image/gif'
  return undefined
}
function codecError(code, message) { return Object.assign(new Error(message), { code }) }
function abortError() { return Object.assign(new Error('图片编码已取消'), { name: 'AbortError', code: 'ABORT_ERR' }) }
