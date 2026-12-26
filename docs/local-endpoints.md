# 本地端点（OpenAI / Anthropic）

两个**并列**的本地出口，可同时开启，都走同一个 `planClient.call()` ——
账号池、换号、captcha、限流全部复用，不另起一套。仅监听 `127.0.0.1`；
跨机器访问自备隧道（SSH 端口转发），本插件不做局域网暴露。

## OpenAI 兼容端点（0.9.0）

`lib/openai-gateway.js`：`GET /v1/models`、`POST /v1/chat/completions`
（SSE + 非流式）、`GET /health`（免 key）。

```yaml
openaiGateway: { enabled: true, port: 17900 }
```

鉴权（0.9.5 起）：**只认分发 key**（面板「OpenAI 网关」区创建，可设限额与
账号钉定；明细见 CHANGELOG 0.9.4–0.9.6）。主 apiKey 已废除 ——
`openai-api-key` 文件与 `DSH_OPENAI_GATEWAY_API_KEY` 环境变量已移除；
一把分发 key 都没有时网关拒绝所有请求（401）。

## Anthropic 端点（pi-ai 回落路线）

`lib/local-endpoint.js`：`POST /v1/messages` 字节级透传上游 SSE。仅当想复用 DSH 自带
`llm-pi-ai` 适配器时开启：

```yaml
- id: zcode-start-plan-pi
  config:
    provider: zcode-start-plan-pi
    endpoint: { enabled: true, port: 17899 }
- id: llm-pi-ai
  config:
    providers:
      zcode-start-plan-pi:
        api: anthropic-messages
        baseURL: http://127.0.0.1:17899
        apiKeyEnv: ZCODE_START_PLAN_LOCAL_TOKEN
```

⚠ token 持久化在 `<dataDir>\endpoint-token.txt`：**端口与 token 都不能每次变**
（profile 里配好的 `baseURL`/`apiKeyEnv` 会随重启失效）。

## 流式响应背压

两个推理端点在写缓冲满时暂停消费上游。等待排空超过 30 秒时断开连接，客户端断开时取消上游请求。

## 请求体预算

两个推理入口单请求上限为 64 MiB，并共享 256 MiB 在途请求体预算；管理入口仍为 64 KiB，且不占用推理预算。带 Content-Length 的请求先预占声明字节数，未声明长度的请求按接收字节增量预占。预算满时返回 HTTP 503；单请求超限返回 413。预算会一直保留到响应完成或连接关闭，解析失败、请求异常中断和客户端断开都会释放预算。超限后停止缓存并丢弃余量。

HTTP 推理请求可选传入 `media_mode`，仅当全局媒体模式为 `ask` 时由核心校验及处理；无交互的 HTTP 请求由核心返回明确错误。HTTP 入口不做自动压缩降级。`planClient.call()` 的显式可暴露错误（`expose === true`）会保留合法 HTTP 状态码、`code` 和 `message`；其他异常只返回通用上游错误，避免泄露内部信息。

## OpenAI 协议陷阱（全部来自参考实现 `deepseek-harness-codearts` 的真机流量）

| 坑 | 症状 | 对策 |
|---|---|---|
| `typeof x === 'string'` vs `!== undefined` | 真实 SSE 里 `content` 与 `reasoning_content` **另一侧恒为 null** ⇒ `.length` 在 null 上崩，首帧就炸 | 一律 `typeof` 判断 |
| 孤儿 `tool` 消息 | 上游 400，而坏历史**每轮原样重放** ⇒ 会话永久报废 | 发请求前剔除配对已坏的结果 |
| 同 id 既有好调用又有坏调用 | 只看 dropped 会删掉好调用的回执 ⇒ 留下孤儿 tool-call，上游照样 400 | 每个有效调用登记一次，回执按顺序消费 |
| 分片带空 `function.name` | 清空已解析的工具名 → `unknown tool ""` | 只接受非空覆盖 |
| 空 assistant（调用被剔光） | 变 wire 上的**空开头发言** ⇒ 上游 `model_param_invalid` | 整条剔除；**正文非空的保留**（那是用户真看到的内容） |
| 上游 `{status:200}` 表业务失败 | 「额度用尽」被客户端读成**成功** | 状态码门禁 400–599 |
| 流缺 `finish` | 半截输出被当完整结果持久化 | **流式与非流式同口径**：`toOpenAiSse` 收尾时未见 `finish` 则发 error chunk、不发 usage/[DONE]；非流式抛 `ended before finish`（0.9.7 补齐流式侧） |
| `tool_choice: required` / 指名函数 | DSH 侧表达不出来 | 直接 400，不静默降级（客户端会误以为约束生效） |

映射口径：

- `reasoning-delta` → **`reasoning_content`**（DeepSeek 系私有名，Cline/qoder 读它）；
  不同时发 `reasoning`（Cline 的写法）——两边同时发会让部分客户端重复渲染
- finish reason：`stop`→`stop`、`tool-calls`→`tool_calls`、`max-tokens`→`length`、
  `aborted`/`error`→`error`
- usage：`inputTokens`（已含缓存）→ `prompt_tokens`；`cached_tokens` 是其**子集**；
  官方明细字段必须给（标准客户端只认官方形态），`prompt_cache_hit_tokens`
  作为私有兼容字段保留（真有缓存命中才发）

## 分发 key 安全策略

- **主 apiKey 已废除（0.9.5，用户决策）**：单 key 无法承载「多客户端各配各的
  限额与账号」，且它是绕过分发 key 限额的后门。网关只认分发 key
- 列表**永不携带 token**（明文或掩码）：每条 key 有稳定公开 `id`（`dk_` 前缀），
  CRUD 按 id 定位；明文 token 只在创建响应里出现一次
- 用量记账在**生成器内部旁路观察** usage chunk：并发消费同一生成器会互相抢帧
  （实测：记账协程吃掉 head 的 reasoning 帧，客户端丢内容）
- `/health` 不校验 key：探活工具不该持凭据
- 日志与错误里**永不打印** token（它会被贴进配置文件和 bug 报告）

## 已踩过的实现 bug

`plan-client` 返回的 `result.decoder` 是 `{ read(): Promise<{done, value?}> }`，
**不是异步生成器**。误当生成器 `for await` 消费会报
`result.decoder.read is not a function`，被 catch 兜住后只发一帧 error chunk ——
表现为「流式回答只有一个 reasoning 帧就断了」。
`tests/openai-gateway.test.mjs` 用**真实 decoder 形状**驱动整条 HTTP 路径防回归。

## OpenAI 上游流结束校验

网关要求 Anthropic SSE 收到 `message_stop` 才能成功收尾。提前 EOF 即使已有
`message_delta` 也按上游错误处理，非流式返回 502，流式发送错误帧且不发送成功用量或
`[DONE]`。完整的非流式 message 对象仍可直接翻译。

## OpenAI 图片输入

用户消息的 `image_url` 转为 Anthropic 图片 source。base64 data URL 使用
`base64` source，其余地址使用 `url` source，随后由共享请求体转换器输出。

## OpenAI 工具历史配对

按历史顺序登记有效调用。提前、重复或缺少对应调用的回执会被剔除。
同一 id 同时出现有效和无效调用时，保留有效调用及其结果。缺失结果 id
仍按请求格式错误处理。

## 共享终止判定

宿主适配器与本地两个 HTTP 出口共用翻译器的终止判定。只有
`message_stop` 或带 content 和 stop_reason 的完整 message 才表示成功。
`message_delta` 后 EOF 仍视为截断。本地 Anthropic 端点非流式返回 502，
流式发送一帧错误；完整 message 在流式出口展开为标准 SSE 事件。
流式转发逐帧等待写入，终止观察不缓存正文和工具参数。

本地 Anthropic 入口按顺序保留用户消息中的文本、base64 图片和 URL 图片，URL 由上游处理。

本地非流式响应按工具块索引拼接 JSON 参数。无分片时保留内联对象，分片无法解析为对象时返回 502。

OpenAI 两种输出模式在工具块结束时补发没有增量的内联调用，已有参数分片时不重复发送。

OpenAI 流式输出仅保留活动工具的标识和名称，块结束后释放。只有非流式出口聚合完整文本、思考和参数。

上游读取超时或超限后立即取消读取并释放锁，错误返回不等待底层传输清理完成。

推理响应体超限时抛出 ZCODE_RESPONSE_TOO_LARGE，禁止将其归入首内容超时、额度不足或换号重试。

两个推理接口会拒绝缺少来源、缺失必需字段或编码不合法的内联图片，返回 HTTP 400 与 INVALID_IMAGE_DATA。图片校验和处理发生在 JSON 解析后，不会下载外链。
