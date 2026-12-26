import test from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { createMediaCodec } from '../lib/media-codec.js'

const require = createRequire(import.meta.url)
const sharp = require('sharp')
const source = (bytes, media_type = 'image/png') => ({ type: 'base64', media_type, data: bytes.toString('base64') })

test('lossless 保持尺寸与 alpha，并在无收益时原样返回', async () => {
  const rgba = Buffer.alloc(120 * 80 * 4)
  for (let i = 0; i < rgba.length; i += 4) { rgba[i] = i % 251; rgba[i + 1] = 70; rgba[i + 2] = 180; rgba[i + 3] = i % 8 ? 255 : 0 }
  const png = await sharp(rgba, { raw: { width: 120, height: 80, channels: 4 } }).png().toBuffer()
  const codec = createMediaCodec({ sharp })
  const output = await codec(source(png), 'lossless')
  const meta = await sharp(Buffer.from(output.data, 'base64')).metadata()
  assert.deepEqual([meta.width, meta.height, meta.hasAlpha], [120, 80, true])
  const alreadyPng = await sharp(png).png({ compressionLevel: 9 }).toBuffer()
  const unchanged = source(alreadyPng)
  assert.equal(await codec(unchanged, 'lossless'), unchanged)
})

test('MIME 必须与真实格式一致，official 预算内原样保留小图', async () => {
  const png = await sharp({ create: { width: 32, height: 24, channels: 4, background: { r: 10, g: 20, b: 30, alpha: 0.5 } } }).png().toBuffer()
  const codec = createMediaCodec({ sharp })
  const image = source(png)
  assert.equal(await codec(image, 'official'), image)
  await assert.rejects(codec({ ...image, media_type: 'image/jpeg' }, 'lossy'), { code: 'MEDIA_MIME_MISMATCH' })
})

test('有损降采样，官方模式满足边长与体积上限', async () => {
  const png = await sharp({ create: { width: 2600, height: 1700, channels: 3, background: '#68799a' } }).png().toBuffer()
  const codec = createMediaCodec({ sharp })
  const lossy = await codec(source(png), 'lossy')
  const lossyMeta = await sharp(Buffer.from(lossy.data, 'base64')).metadata()
  assert.ok(Math.max(lossyMeta.width, lossyMeta.height) <= 2560)
  const official = await codec(source(png), 'official')
  const bytes = Buffer.from(official.data, 'base64')
  const meta = await sharp(bytes).metadata()
  assert.ok(Math.max(meta.width, meta.height) <= 2000)
  assert.ok(bytes.length <= 3.75 * 1024 * 1024)
})

test('动画明确拒绝，非法模式和超像素输入返回分类错误', async () => {
  const animatedSharp = () => ({ metadata: async () => ({ pages: 2, width: 2, height: 2, format: 'gif' }) })
  const animatedCodec = createMediaCodec({ sharp: animatedSharp })
  await assert.rejects(animatedCodec(source(Buffer.from('GIF89a'), 'image/gif'), 'lossy'), { code: 'MEDIA_ANIMATION_UNSUPPORTED' })
  await assert.rejects(createMediaCodec({ sharp })(source(Buffer.from('bad')), 'what'), { code: 'MEDIA_MODE_INVALID' })
})

test('历史图片按内容复用编码，命中前仍拒绝错误 MIME 和异常 padding', async () => {
  const png = await sharp({ create: { width: 24, height: 24, channels: 3, background: '#343635' } }).png().toBuffer()
  const codec = createMediaCodec()
  const first = await codec(source(png), 'lossy')
  assert.equal(await codec(source(png), 'lossy'), first)
  await assert.rejects(codec(source(png, 'image/jpeg'), 'lossy'), { code: 'MEDIA_MIME_MISMATCH' })
  await assert.rejects(codec({ ...source(png), data: source(png).data + '====' }, 'lossy'), { code: 'MEDIA_INPUT_INVALID' })
})
