import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

const client = readFileSync(new URL('../client.js', import.meta.url), 'utf8')
const readLocale = (name) => JSON.parse(readFileSync(new URL(`../locale/${name}.json`, import.meta.url), 'utf8'))

test('多媒体设置支持五种模式，summary 默认值为无损压缩并提交全局模式', () => {
  assert.match(client, /const MEDIA_MODES = \['original', 'official', 'lossless', 'lossy', 'ask'\]/)
  assert.match(client, /data\?\.mediaMode\) \? data\.mediaMode : 'lossless'/)
  assert.match(client, /act\('\/media-mode', \{ mode: event\?\.target\?\.value \}\)/)
})

test('聊天 composer 全局待询问可四选一或取消，带请求 id 且轮询清理定时器', () => {
  assert.match(client, /fetch\(`\$\{API\}\/media-pending`\)/)
  assert.match(client, /fetch\(`\$\{API\}\/media-choice`/)
  assert.match(client, /JSON\.stringify\(\{ id: pending\.id, mode \}\)/)
  assert.match(client, /MEDIA_MODES\.filter\(\(mode\) => mode !== 'ask'\)/)
  assert.match(client, /choose\('cancel'\)/)
  assert.match(client, /clearTimeout\(timer\)/)
  assert.ok(client.includes("const MEDIA_SLOT = 'conversation.composer.dock'"))
  assert.match(client, /ctx\.slots\.register\(\{ name: MEDIA_SLOT, id: 'zcode-start-plan-media-pending'/)
})

test('中英文 locale 都包含处理方式选项', () => {
  for (const lang of ['zh', 'en']) {
    const locale = readLocale(lang)
    for (const key of ['mediaMode', 'mediaOriginal', 'mediaOfficial', 'mediaLossless', 'mediaLossy', 'mediaAsk', 'mediaCancel', 'mediaPendingSummary']) {
      assert.equal(typeof locale[key], 'string', `${lang}.${key}`)
    }
  }
})
