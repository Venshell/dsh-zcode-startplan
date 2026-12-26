export const DEFAULT_MEDIA_MODE = 'lossless'
export const MEDIA_CHOICES = Object.freeze(['original', 'official', 'lossless', 'lossy'])
export const isMediaMode = mode => mode === 'ask' || MEDIA_CHOICES.includes(mode)

export function mediaError(code, status, message) {
  return Object.assign(new Error(message), { code, status, expose: true })
}

// 只保存草稿标识和模式。同会话排队消息按提交顺序消费，改选保留原顺序。
export function createMediaChoices({ now = Date.now } = {}) {
  const drafts = new Map()
  function prune() {
    const time = now()
    for (const [id, draft] of drafts) if (draft.expires <= time) drafts.delete(id)
  }
  return {
    clear: () => drafts.clear(),
    save(session, id, mode) {
      prune()
      if (![session, id].every(s => typeof s === 'string' && s.length > 0 && s.length <= 256)) return false
      if (drafts.has(id) && drafts.get(id).session !== session) return false
      if (mode === 'cancel') { drafts.delete(id); return true }
      if (!MEDIA_CHOICES.includes(mode)) return false
      if (!drafts.has(id) && drafts.size >= 64) throw mediaError('MEDIA_BUSY', 503, '图片草稿选择已满')
      drafts.set(id, { session, mode, expires: now() + 30 * 60_000 })
      return true
    },
    take(session) {
      prune()
      for (const [id, draft] of drafts) {
        if (draft.session !== session) continue
        drafts.delete(id)
        return draft.mode
      }
    },
  }
}

export function mediaRoutes(deps, { readJsonBody, writeJson, guard, prefix }) {
  return ['media-mode', 'media-choice'].map(name => ({
    kind: 'exact', path: prefix + '/' + name,
    handler: guard(async (req, res) => {
      if (name === 'media-mode' && req.method === 'GET') {
        return writeJson(res, 200, { ok: true, mode: deps.settings?.mediaMode ?? DEFAULT_MEDIA_MODE })
      }
      if (req.method !== 'POST') return writeJson(res, 405, { ok: false, error: 'METHOD_NOT_ALLOWED' })
      if (!/^application\/json(?:;|$)/i.test(req.headers?.['content-type'] ?? '')) {
        return writeJson(res, 415, { ok: false, error: 'JSON_REQUIRED' })
      }
      const body = await readJsonBody(req)
      if (name === 'media-choice') {
        if (deps.settings?.mediaMode !== 'ask') return writeJson(res, 409, { ok: false, error: 'MEDIA_MODE_CHANGED' })
        try {
          const ok = deps.mediaChoices?.save(body?.sessionId, body?.id, body?.mode)
          return writeJson(res, ok ? 200 : 400, ok ? { ok } : { ok: false, error: 'INVALID_MEDIA_CHOICE' })
        } catch (error) {
          if (!error.expose) throw error
          return writeJson(res, error.status, { ok: false, error: error.code })
        }
      }
      if (!isMediaMode(body?.mode)) return writeJson(res, 400, { ok: false, error: 'MEDIA_MODE_INVALID' })
      if (!deps.setMediaMode?.(body.mode)) return writeJson(res, 500, { ok: false, error: 'MEDIA_SAVE_FAILED' })
      writeJson(res, 200, { ok: true, mode: body.mode })
    }),
  }))
}
