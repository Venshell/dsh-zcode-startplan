/**
 * 模型消融诊断：绕过 checkModelId 目录校验，直接用 plan-client 探任意模型。
 * 同时打印 client/configs 目录与 billing 权益里的模型名 —— 排查「权益有、目录无」。
 *
 * 用法：node scripts/probe-model.mjs [模型id] [--version=x.y.z]
 *   模型id 缺省 GLM-5.4；--version 强设门控下限（消融版本闸门用）。
 */
import { AccountPool, SqliteStore, resolveDbFile } from '../lib/pool.js'
import { fetchModels, fetchBalance } from '../lib/upstream-api.js'
import { ZcodePlanClient } from '../lib/plan-client.js'
import { CaptchaMinter } from '../lib/captcha/minter.js'
import { setGatedMinAppVersion, currentGatedMinAppVersion } from '../lib/upstream.js'

const MODEL = process.argv[2] ?? 'GLM-5.4'
const versionArg = process.argv.find((arg) => arg.startsWith('--version='))
if (versionArg !== undefined) {
  const raised = setGatedMinAppVersion(versionArg.slice('--version='.length))
  console.log(`门控版本下限已设为：${currentGatedMinAppVersion()}（raised=${raised}）`)
}

const CDP_PORT = Number(process.env.ZCODE_START_PLAN_CDP_PORT ?? 9229)

const store = await new SqliteStore(resolveDbFile(process.env))
const pool = new AccountPool({ store, log: () => {} })
const minter = new CaptchaMinter({ debugPort: CDP_PORT, log: () => {} })

try {
  const entries = pool.list({ withCredentials: true }).filter((e) => e.enabled)
  if (entries.length === 0) throw new Error('没有启用账号')
  const first = entries[0]

  const catalog = await fetchModels(first.credential)
  console.log('── client/configs builtinModels 目录 ──')
  for (const m of catalog ?? []) console.log(`  ${m.id}  ctx=${m.contextWindow} max=${m.maxTokens} image=${m.supportsImage} levels=${JSON.stringify(m.reasoningLevels)}`)

  const balance = await fetchBalance(first.credential)
  console.log('── billing/balances 权益桶 ──')
  for (const b of balance?.buckets ?? []) console.log(`  ${b.showName}  available=${b.availableUnits}/${b.totalUnits}`)

  console.log(`── 直接探 ${MODEL}（绕过目录校验）──`)
  const client = new ZcodePlanClient({ pool, minter, log: () => {} })
  const started = Date.now()
  const result = await client.call({
    options: {
      model: MODEL,
      messages: [{ role: 'user', content: [{ type: 'text', text: 'ping（只回复 pong）' }] }],
    },
    maxTokens: 64,
  })
  let text = ''
  let thinking = ''
  const collect = (data) => {
    if (data?.type !== 'content_block_delta') return
    if (data.delta?.type === 'text_delta') text += data.delta.text
    else if (data.delta?.type === 'thinking_delta') thinking += data.delta.thinking ?? ''
  }
  for (const event of result.head) collect(event.data)
  if (result.decoder !== undefined) {
    for (;;) {
      const next = await result.decoder.read()
      if (next.done === true) break
      collect(next.value.data)
    }
  }
  console.log(`✓ ${MODEL} 可用（账号 ${result.accountId.slice(0, 8)}，${Date.now() - started}ms）`)
  console.log(`  回复：${(text || thinking || '（空）').slice(0, 200)}`)
} catch (error) {
  console.log(`✗ ${error?.code ?? 'ERR'}: ${error instanceof Error ? error.message : String(error)}`)
  process.exitCode = 1
} finally {
  minter.dispose()
  store.close()
}
