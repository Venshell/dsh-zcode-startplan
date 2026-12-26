import { randomUUID } from 'node:crypto'

export const DEFAULT_MEDIA_MODE = 'lossless'
export const MEDIA_CHOICES = Object.freeze(['original', 'official', 'lossless', 'lossy'])
export const isMediaMode = mode => mode === 'ask' || MEDIA_CHOICES.includes(mode)

export function mediaError(code, status, message) {
  return Object.assign(new Error(message), { code, status, expose: true })
}

/** 每个运行时单独持有队列。管理界面只收到数量与大小，绝不下发附件或会话内容。 */
export function createMediaPrompts({ timeoutMs = 90_000 } = {}) {
  const queue = new Map()
  function cancelAll() {
    for (const item of queue.values()) item.settle('cancel')
  }
  return {
    cancelAll,
    pending: () => queue.values().next().value?.info ?? null,
    choose(id, mode) {
      const item = queue.get(id)
      if (!item || (mode !== 'cancel' && !MEDIA_CHOICES.includes(mode))) return false
      item.settle(mode)
      return true
    },
    async ask(count, bytes, signal) {
      if (queue.size >= 8) throw mediaError('MEDIA_BUSY', 503, '等待图片处理选择的请求过多')
      if (signal?.aborted) throw mediaError('ABORTED', 409, '请求已取消')
      const id = randomUUID()
      return new Promise((resolve, reject) => {
        const onAbort = () => settle('cancel')
        const timer = setTimeout(() => settle('timeout'), timeoutMs)
        function settle(mode) {
          if (!queue.delete(id)) return
          clearTimeout(timer)
          signal?.removeEventListener('abort', onAbort)
          if (mode === 'cancel') reject(mediaError('ABORTED', 409, '请求已取消'))
          else if (mode === 'timeout') reject(mediaError('MEDIA_CHOICE_TIMEOUT', 408, '等待图片处理选择超时'))
          else resolve(mode)
        }
        queue.set(id, { info: { id, count, bytes }, settle })
        signal?.addEventListener('abort', onAbort, { once: true })
      })
    },
  }
}

export function mediaRoutes(deps, { readJsonBody, writeJson, guard, prefix }) {
  return ['media-mode', 'media-pending', 'media-choice'].map(name => ({
    kind: 'exact', path: prefix + '/' + name,
    handler: guard(async (req, res) => {
      const pending = name === 'media-pending'
      if (req.method !== (pending ? 'GET' : 'POST')) return writeJson(res, 405, { ok: false, error: 'METHOD_NOT_ALLOWED' })
      if (pending) return writeJson(res, 200, { ok: true, mode: deps.settings?.mediaMode ?? DEFAULT_MEDIA_MODE, pending: deps.mediaPrompts?.pending() ?? null })
      if (!/^application\/json(?:;|$)/i.test(req.headers?.['content-type'] ?? '')) {
        return writeJson(res, 415, { ok: false, error: 'JSON_REQUIRED' })
      }
      const body = await readJsonBody(req)
      if (name === 'media-choice') {
        const ok = deps.mediaPrompts?.choose(body?.id, body?.mode) === true
        return writeJson(res, ok ? 200 : 409, ok ? { ok } : { ok, error: 'MEDIA_CHOICE_EXPIRED' })
      }
      if (!isMediaMode(body?.mode)) return writeJson(res, 400, { ok: false, error: 'MEDIA_MODE_INVALID' })
      if (!deps.setMediaMode?.(body.mode)) return writeJson(res, 500, { ok: false, error: 'MEDIA_SAVE_FAILED' })
      writeJson(res, 200, { ok: true, mode: body.mode })
    }),
  }))
}
