/** 两个推理端点共享图片请求预算，管理端点只接收小型配置。 */
export const INFERENCE_BODY_BYTES = 32 * 1024 * 1024
export const MANAGEMENT_BODY_BYTES = 64 * 1024

/** 超限后释放已缓存数据，继续消费并丢弃余量，让协议层有机会写回 413。 */
export function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let size = 0
    let settled = false
    const fail = (error) => {
      if (settled) return
      settled = true
      chunks.length = 0
      reject(error)
    }
    req.on('error', fail)
    req.on('aborted', () => fail(Object.assign(new Error('请求已中断'), { code: 'REQUEST_ABORTED' })))
    req.on('data', (chunk) => {
      if (settled) return
      size += chunk.length
      if (size > limit) {
        fail(Object.assign(new Error(`请求体超过 ${limit} 字节上限`), { code: 'BODY_TOO_LARGE' }))
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      if (settled) return
      settled = true
      resolve(Buffer.concat(chunks, size).toString('utf8'))
    })
  })
}
