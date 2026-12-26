/** 等待写缓冲排空。超时主动断开，由端点的 close 回调取消上游。 */
export async function writeFrame(res, frame, timeoutMs = 30_000) {
  if (res.destroyed || res.writableEnded) return false
  if (res.write(frame)) return true
  return new Promise((resolve) => {
    const finish = (ready) => {
      clearTimeout(timer)
      res.off('drain', drained)
      res.off('close', closed)
      res.off('error', closed)
      resolve(ready)
    }
    const drained = () => finish(true)
    const closed = () => {
      finish(false)
      if (!res.destroyed) res.destroy()
    }
    const timer = setTimeout(closed, timeoutMs)
    res.once('drain', drained)
    res.once('close', closed)
    res.once('error', closed)
    if (res.destroyed || res.writableEnded) closed()
  })
}
