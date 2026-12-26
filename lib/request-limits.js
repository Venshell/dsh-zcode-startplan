// API 解析前只限制传输和并发。上游限制仅用于转换后的完整 JSON。
export const INFERENCE_BODY_BYTES = 128 * 1024 * 1024
export const INFERENCE_BUDGET_BYTES = 256 * 1024 * 1024
export const UPSTREAM_BODY_BYTES = 64 * 1024 * 1024
// base64 每四个字符最多承载三个字节，编码器可处理整个接收窗口内的单图。
export const IMAGE_INPUT_BYTES = INFERENCE_BODY_BYTES / 4 * 3
