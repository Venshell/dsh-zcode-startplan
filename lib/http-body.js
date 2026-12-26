/** 两个推理端点共享图片请求预算，管理端点只接收小型配置。 */
export { INFERENCE_BODY_BYTES, INFERENCE_BUDGET_BYTES } from './request-limits.js'
import { INFERENCE_BUDGET_BYTES } from './request-limits.js'
export const MANAGEMENT_BODY_BYTES = 64 * 1024

/** 在途请求体字节预算。超出预算的请求由入口立即返回 503。 */
export class RequestBodyBudget {
  #used = 0
  constructor(limit = INFERENCE_BUDGET_BYTES) { this.limit = limit }
  get used() { return this.#used }
  reserve(bytes) {
    if (!Number.isSafeInteger(bytes) || bytes < 0 || this.#used + bytes > this.limit) return false
    this.#used += bytes
    return true
  }
  release(bytes) { this.#used = Math.max(0, this.#used - bytes) }
}

export const inferenceBodyBudget = new RequestBodyBudget()

/**
 * 超限/失败时释放已缓存数据并 drain 请求。带 budget 时返回 lease，调用方须
 * 在完整业务请求结束后调用 release；声明长度预占，未知长度按收到的字节增长。
 */
export function readBody(req, limit, budget) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let size = 0
    let reserved = 0
    let settled = false
    let released = false
    const release = () => {
      if (released) return
      released = true
      budget?.release(reserved)
      reserved = 0
    }
    const fail = (error) => {
      if (settled) return
      settled = true
      chunks.length = 0
      release()
      req.resume()
      reject(error)
    }
    req.on('error', fail)
    req.on('aborted', () => fail(Object.assign(new Error('请求已中断'), { code: 'REQUEST_ABORTED' })))
    const declared = Number(req.headers?.['content-length'])
    if (budget && Number.isSafeInteger(declared) && declared >= 0) {
      if (declared > limit) return fail(Object.assign(new Error(`请求体超过 ${limit} 字节上限`), { code: 'BODY_TOO_LARGE' }))
      if (!budget.reserve(declared)) return fail(Object.assign(new Error('推理请求内存预算已满'), { code: 'BODY_BUDGET_FULL' }))
      reserved = declared
    }
    req.on('data', (chunk) => {
      if (settled) return
      size += chunk.length
      if (size > limit) { fail(Object.assign(new Error(`请求体超过 ${limit} 字节上限`), { code: 'BODY_TOO_LARGE' })); return }
      if (budget && size > reserved) {
        const extra = size - reserved
        if (!budget.reserve(extra)) { fail(Object.assign(new Error('推理请求内存预算已满'), { code: 'BODY_BUDGET_FULL' })); return }
        reserved += extra
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      if (settled) return
      settled = true
      const body = Buffer.concat(chunks, size).toString('utf8')
      chunks.length = 0
      resolve(budget ? { body, release } : body)
    })
  })
}
