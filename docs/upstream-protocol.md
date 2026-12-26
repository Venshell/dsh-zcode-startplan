# 上游协议硬约束（来自实测，不要"优化"）

README 只留清单，本文记录每条的**症状、机制与本插件的处理**。
带「实测」的条目在 CHANGELOG 里有对应验证记录。

## 3012 准入：身份块与日期块

推理端点有**两道独立闸门**，必须同时满足才真正处理请求（1.0.6，issue #9 / PR #10，见 CHANGELOG）。身份文本对不上是 `405`（CHANGELOG 把少 1 字符、改 1 字符、前置垃圾记为 `405 + 3012`）；版本过低**不是** 3012，是后文的「200 + 静默确认」。只补其中一道仍然不通。

| 现象 | 后果 | 本插件的处理 |
|---|---|---|
| `system` 不是**当前官方原文**的逐字节（少 1 个尾字符、中间改 1 字符、前置垃圾；3.x 旧文案与块间插入见下表） | `405 + 3012 unusual activity`，**有账号冷却惩罚**（30 分钟；24h 内第 3 次起 24 小时；5 次停用） | `lib/anthropic-body.js`：block[0] **只放** 35 字符 `You are ZCode, an interactive agent`；block[1] 以 1229 字符 stable 段开头，再接 `# Environment` 与调用方 system。判据是逐字节，**不要**改成「以前缀开头」或允许近似 |
| `system` **数组超过 3 块**（issue #7 实测） | 同上（`405 + 3012`），第 4 块无论内容必挂 | 只发 **2 块**（cliPrefix / 合并尾块）给外部包装器留 1 块余量；`clampSystemBlocks` 在 `buildUpstreamBody` 出口兜底裁剪 |
| `system` 传单个长字符串而非块数组 | 同上（3012） | 始终发块数组 |
| 首轮 user 消息缺 `<system-reminder>` 日期块 | 同上（3012） | 幂等插入到**内容数组**最前面 |

身份块的许可证出处仍是开源 [ZCode](https://github.com/zai-org/ZCode) 的
`identity.ts`（Apache-2.0）。0.5.3 记录的「与 `identity.ts` 逐字一致」对的是
**3.x** intro：42 字符 `You are ZCode, an interactive coding agent`。
1.0.6 起准入文本换成**当前官方原文**（CHANGELOG：3.x → 4.0.0 已变）。身份消融里这句旧文案是 405。
1.0.5 两道一起踩中（旧文案，并且推理版本停在 `3.14.3`）时，实测是静默确认，不是 405。
`assemble.js` 挂载时只用 `fetchLatestClientVersion()` 把**版本下限**抬到官方最新，
**身份文本不会跟着改**，要人工同步 `OFFICIAL_CLI_PREFIX` / `OFFICIAL_STABLE_SECTIONS`。
官方发版后若突然大面积 3012，先比对这两个常量，**不要为调试反复触发 3012**。

### 3012 的消融矩阵与「请求形状指纹」（issue #6 第六节，2026-11-16 实测）

同一账号、同一端点、同一时刻，仅改请求形状：

| 请求形状 | 结果 |
|---|---|
| 无 system / 手写 fetch（无身份块） | `405 + 3012 unusual activity`（响应头带阿里云 ESA 风控 cookie） |
| 只有当时的 cliPrefix（`You are ZCode, an interactive coding agent`，42 字符） | 3012 |
| 当时的 cliPrefix + 当时的 stable 段 | 200（**只对 2026-11-16 的 3.x 原文**。1.0.6 起这组旧文案不再通过，见下） |
| **4 块（任意第 4 块，issue #7 实测）** | `405 + 3012` ← 上游对 system 数组长度的硬上限是 3 |
| 2 块（issue #7 修后形态） | 200 |

上一表里「cliPrefix + stable 即 200」描述的是**当时的官方原文**。1.0.6
（issue #9 / PR #10，CHANGELOG）把身份闸门收成「逐字节等于**当前**官方原文」，
旧的 42 字符 intro 不能再当成通过条件。

| 形状（S0 = 现行 cliPrefix，S1 = 现行 stable 段） | 结果 |
|---|---|
| `[S0, S1]` | 200 |
| `[S0, S1 + 尾巴]` | 200（尾部追加无害。本插件把 `# Environment` 和调用方 system 接在 stable 段后面） |
| S1 少 1 个尾字符、中间改 1 个字符、前置垃圾 | `405 + 3012`（CHANGELOG 1.0.6） |
| `[S0, 垃圾, S1]`、3.x 旧文案（含上面那条 42 字符 intro） | 405（`lib/anthropic-body.js` 里随 1.0.6 写下的消融；不要把旧 intro 换回去） |

现行原文在 `lib/anthropic-body.js`：`OFFICIAL_CLI_PREFIX` 是 35 字符
`You are ZCode, an interactive agent`，`OFFICIAL_STABLE_SECTIONS` 是 1229 字符。
`cache_control` 打在官方块上不影响这道闸门。

⚠ **不要改回去**：不要只检查前缀，不要允许近似，不要把 intro 换回
`…interactive coding agent`。少 1 个字符就是 `405 + 3012`。

结论：**3012 首先是请求形状指纹问题，不只是账号/频率问题**——风控在请求体里
找的是「官方客户端的结构性特征」（**当前**身份原文 + 日期块 + tools 断点这套组合），
缺失或形状不对就拦，与该账号是否被标记过无关。这解释了两类历史现象：

1. 「账号明明正常，某些入口却全被拦」：被拦的入口少了身份块（历史上：绕过
   `buildUpstreamBody` 直发上游的路径）；
2. 「换号救不了 3012」：形状不变，换哪个号都还是同一个指纹。

因此准入判据**必须**长在 `buildUpstreamBody` 的结构里（而不是调用方自觉传入），
任何新的上游请求路径都要过这条组装管线；`buildZcodeSystemBlocks` 之后追加的
caller system 只是内容、不改变准入结构。

### ⚠ 第三方 fetch 包装器会让「发出去的」≠「插件日志里的」（issue #7）

**插件自身的日志只反映 `#fetchImpl` 之前的字节**；若宿主安装了包装
`globalThis.fetch` 的插件（上下文管理、代理、遥测类，实测元凶
billion-context 0.1.216 会对 `/messages` 注入自己的 system 块），转发后的
body 可能与插件发出的不同——此时插件侧所有日志都正常，上游却 3012，极难排查。
这就是 `buildZcodeSystemBlocks` 只发 2 块（而非看似更「官方」的 3 块）的原因：
给包装器留 1 块余量（2+1=3 通过；3+1=4 必挂）。同理 `bin/cli.mjs probe`
不经过宿主 fetch 链，probe 通 ≠ 宿主对话通。

## captcha 时序

| 现象 | 后果 | 处理 |
|---|---|---|
| 每次请求都产出 captcha | 白耗设备信誉与 0.5–7 秒 | 先不带，被 `3007` 拒才产出（「要了才取」），成功则清 2 分钟记忆 |
| 同一 captcha param 复用 | 必 `3007` | 每轮重试都重新产出 |
| 普通浏览器 / `about:blank` 出 captcha | 二次 mint 必 F001 | 用**真实 https origin** 的离屏 iframe（宿主 Electron，CDP） |

## 错误码语义（混用会带错排查方向）

### 上游业务码

| 码 | 语义 | 处理 |
|---|---|---|
| `3007` | captcha 校验失败 | 换新 param 重试（最多 2 次），**不换号** |
| `3009` | 并发限流（瞬态） | 60s **忙标记**（软优先级）+ 退避 1500/3000ms，穷尽换号；**不当成额度限流落库** |
| `3012` | 风控（**账号冷却惩罚递进**：30 分钟 → 24h 内第 3 次起 24 小时 → 5 次停用） | **绝不重试**；并**自动清除该账号×该模型的限流标记**（见下） |
| `1005` / `1113` | 额度/资源包用尽 | 标记限流到当日 24:00（UTC+8），换号 |
| `401` / `1002` | 凭据失效 | 重新登录，**换号救不了**（必须落 `AUTH`，不是 `QUOTA`） |

### 插件抛给宿主的码（决定宿主重试策略）

宿主的 `llm-retry` 只看 code。**码与语义错配＝用户被重试坑**。

| 插件码 | 触发来源 | 宿主应做 | 在回退名单 |
|---|---|---|---|
| `RISK_BLOCKED` | 上游 `3012` / `unusual activity` | **不重试** | ❌ 否（账号级惩罚，换通道常是同一批账号） |
| `RATE_LIMIT` | 上游 `3009` 并发限流 | 可重试 | ✅ 是 |
| `QUOTA` | `1005` / `1113` | 不重试 | ✅ 是 |
| `TIMEOUT` | 首内容超时 / 流内静默（`HEAD_TIMEOUT_CODE`） | 可重试 | ✅ 是 |
| `AUTH` | `401` / `1002` / 凭据不可用 | 不重试 | ❌ 否 |
| `CAPTCHA_FAILED` | captcha 产出或校验失败 | 不重试 | ❌ 否 |
| `PROVIDER_ERROR` | 网络 / 5xx / 其它；**以及** 64 字节静默确认（版本闸门，1.0.6，**不是额度**） | 可重试 | ❌ 否 |

⚠ **历史事故**：3012 曾抛 `RATE_LIMIT`，导致界面上一边写「请勿连续重试」、
另一边宿主已经重试到 `3/5`（issue #3）。`RISK_BLOCKED` 就是为此新增的独立码。

### 3012 的自动恢复（用户明确要求）

3012 **可能是误判**。因此插件拿到 3012 时：

1. 抛 `RISK_BLOCKED`（宿主不重试）；
2. **在抛错之前**调 `pool.clearModelRateLimits(accountId, [modelId])` 清掉该账号该模型的
   限流标记 —— 面板原本要用户手点「清除限流」，现在自动做；
3. 本次请求仍然不重试（冷却惩罚是账号级的，重试会加重）。

用户看到的是「已自动清除限流标记，可立即重试」，而不是一个需要手动恢复的死局。

### `last_error` 不是判据

`last_error` 是**历史文本、没有时间戳**，只用于面板展示。**不得**用它决定选号：

- 反例（已修）：见 `last_error` 写着 1005 就跳过账号 ⇒ 额度次日恢复后仍被跳过，
  表现为「`/routing` 显示 `usable: true`，但统一选号选不出号」；
- 正解：选号只看 `model_rate_limits[modelId]` 这个**带明确过期时刻**的硬标记；
  真耗尽时由本次响应的 1005 写入它，之后的请求才被挡。

忙账号被后续请求反复撞会让并行会话的退避**串行叠加**直至全部超时 ⇒
选号两档：先取不忙的（`pool.pick` 第一档），全忙才回落排队。

## 200 里包裹业务错误

本渠道实测会返回 `HTTP 200 + application/json + {"code":1005,...}`，
以及「200 但零内容」。`code !== 0` 才是业务错误。直接透传的后果：错误码被当成空响应丢掉、账号被反复使用、
用户看到空回答。`lib/sse.js` 先读首帧识别 `{code,msg}` / `{type:error}` / 裸 `{error}`，
按错误表处置后再决定换号或报错。`code: 0` **不是**错误，`extractUpstreamError` 会放过它。

### 静默确认不是额度用尽（1.0.6，issue #9 / PR #10）

官方 system 块齐备、但 `x-zcode-app-version` 低于 `3.19.0` 时，上游不报错，
回的是 **HTTP 200 + 恰好 64 字节** `{"code":0,"msg":"","logid":"…"}`：
请求被收下，然后什么都不做。CHANGELOG 1.0.6 记录的消融：`3.14.3` / `3.18.2`
得到这份空体，`3.19.0` / `4.0.0` 才是 `200 text/event-stream`。

`sse.js` 的 `isSilentAck()` 按形状把它从「零内容」里分开：`code === 0`，且没有
`data` / `result` / `content` / `choices` / `output`。识别不靠「是不是 64 字节」这一刀。
`plan-client` 看到 `silentDrop` 就**不打额度标记、不换号**（换号同样静默），
直接抛 `PROVIDER_ERROR`，并说明要查版本下限和官方身份块。

⚠ **不要把 `silentDrop` 并回零内容分支。** 零内容会进观察窗，窗口内第二次升级成当日硬标记。
静默确认走那条路，面板余额和「额度已用尽」会永远对不上——那就是这个 bug 的形态。

真正的「200 但零内容」（不是静默确认）仍走观察窗 / 换号。该分支必须把
`lastSwitchReason` 设成 `'timeout'`（issue #9）：1.0.6 之前这里**从不赋值**，
终态落到 `'none'`，再被当成 `quota`，宿主写成「当前请求的额度已用尽」。
零内容不证明额度用尽；真用尽走 `code: 1005`。

## 思考档位（`output_config.effort`，1.0.8 起真正下发）

| 现象 | 后果 | 处理 |
|---|---|---|
| 宿主把用户选的档位放在 `GenerateOptions.reasoningEffort`，插件不读它 | **纯静默降级**：UI 显示已切档、上游按默认档位出词，不报错不告警 | `buildUpstreamBody` 经 `effortWireFields()` 映射成 `output_config.effort` |
| wire 形态靠猜 | 发错字段可能触发 `3012`（账号冷却惩罚） | 形态取自上游目录自己下发的 `builtinModels[*].reasoning.levels[key].anthropic.set`：`[{path:["output_config","effort"], value:"<level>"}]` |
| 另加 `thinking: {type:'disabled'}` 之类兄弟字段 | 上游 `1210` 拒单 | **只发 `output_config.effort`**，不带任何兄弟字段 |
| 未知 / 脏档位透传到 wire | 可能触发风控 | 七档白名单（`none`/`minimal`/`low`/`medium`/`high`/`xhigh`/`max`）+ 大小写空白归一，**未知一律不发**（宁可让上游用默认） |
| 只补一个兼容出口的逆映射 | 「直连能切档、走本地端点切档无效」 | 两个出口各补一份：`local-endpoint.js` 读 `output_config.effort`（Anthropic 形态）、`openai-gateway.js` 读 `reasoning_effort`（OpenAI 形态） |

实测（2026-12-05，GLM-5.4，同一道行程题，每档两次）：

| effort | thinking 字符数 | 输出 tokens |
|---|---|---|
| 不发 | 437 / 557 | 237 / 323 |
| `none` | **0 / 0** | 78 / 26 |
| `minimal` | 0 / 0 | 89 / 26 |
| `medium` | 0 / 243 | 129 / 169 |
| `max` | 384 / 578 | 223 / 228 |

⇒ `none` / `minimal` 确实关闭思考，`high` 以上才有 thinking。

## 图片与模型能力

### 图片编码边界

`lib/media-codec.js` 导出 `createMediaCodec()`，接收 Anthropic `{type:'base64', media_type, data}`，并以 `lossless`、`lossy` 或 `official` 编码。无损只重编码无 EXIF/ICC 的 8 位 PNG，保持像素尺寸与透明度；其它格式、带元数据、非 8 位或动画均原样保留。有损模式做适度缩放并编码 WebP。官方模式限制最长边 2000 像素、输出不超过 3.75 MiB；原图已在预算内则原样保留，无法满足时抛 `MEDIA_OFFICIAL_LIMIT`，不会假报成功。输入 MIME 会与文件签名校验。

按规范 base64 摘要查缓存，未命中时仅在获得编码槽后分配完整解码缓冲。编码输入窗口按 128 MiB 接收上限折算为 96 MiB、解码上限为 4000 万像素；超大像素无损模式原样返回，其它模式拒绝。动画（多帧）在有损/官方模式明确拒绝，避免静默丢帧。成功结果使用最多 32 条且总计 16 MiB 的 LRU 缓存，队列最多等待 32 项，并对相同内容和模式的并发请求去重；编码并发默认 2。Sharp 通过 `createRequire(import.meta.url)` 加载，可使用 Node 的 `NODE_PATH`。无损模式在 Sharp 缺失时原样回退并发出 `MEDIA_CODEC_FALLBACK` warning；有损和官方模式报 `MEDIA_CODEC_UNAVAILABLE`。当前转换不保留 EXIF、ICC 等元数据；有损 WebP 不保证无损透明边缘，调用方需按模式选择。取消信号在排队前和编码开始前检查，Sharp 正在执行时不能中断其原生操作。

| 现象 | 后果 | 处理 |
|---|---|---|
| DSH 的 image 块是**持久引用**（`{type:'image', attachment:ref}`），不是 base64 | 只认内联 base64 会把图片**静默丢弃** | 组 body 前经附件服务 `readImageRequest` 解析成字节再编码（`ctx.get('attachments')` 探测，刻意不进 inject —— inject 是硬依赖，服务缺席会挂起整个插件） |
| 上游模型目录 `capabilities.vision` 决定图片能力 | 宿主对声明不含 `image` 的模型直接拒带图消息 | `GLM-5.3-Flash` 实测 `vision:true` 可传图；`GLM-5.3` 为空，带图请换 Flash |
| **目录里没有的新模型**（GLM-5.4）能力未知 | 猜错会让带图请求退化成占位文本，或凭空多出一个「能发图」的模型 | 兜底表里的值必须实测：GLM-5.4 `supportsImage: true`（图「7」→答 7、图「3」→答 3；不带图问同一问题时它说看不到图） |
| 用纯色块问「什么颜色」来验视觉 | 会得到错误结论（实测红→空、蓝→红、绿→黄，都是**猜的**） | 判据只能是「同一问题换图、输出随之改变」。别用颜色题复验 |
| 非流式 JSON 用 SSE 特征串判内容 | 正常回答被判空 → **账号被错误标记限流** | 按 content-type 分流，JSON 走结构解析 |

## 时间与渠道

- `expires_at` **当毫秒用** → 刚点登录就"授权超时"。`toEpochMs()` 按数量级归一（秒/毫秒）
- 非法渠道 provider → 上游 500 `code:1000`。渠道白名单（`bigmodel` / `zai`）在激活期就拒

## 领取与活动发现

| 现象 | 后果 | 处理 |
|---|---|---|
| 领取前不补活跃上报 | `preview` 恒为空 → 永远"没得领" | 每次查 preview 前先发 `app_launch` + `app_daily_active` |
| 靠 `/billing/preview` 探测活动 | 1024 这类活动**只在 marketing/touch 里**（preview 恒空，与「没活动」同形） | 双来源合并（0.8.0） |
| marketing/claim 用低于门控的版本号 | `1004 no permission` / 投放恒空（`3.14.3` 实测，0.8.0） | 这两条路径走 `zcodeVersionGatedAppVersion`（凭据版本与下限取较大者）。凭据里的 `app_version` 本身不改写 |
| **推理端点版本低于 `3.19.0`**（1.0.6 修正） | 官方 system 块齐备时：`3.14.3` / `3.18.2` → HTTP 200 + 恰好 64 字节静默确认；`3.19.0` / `4.0.0` → `200 text/event-stream`。旧结论「推理路径不抬、3.14.3 可用」**作废**：那是在**没有官方 system 块**时取的，3012 把版本闸门盖住了（issue #9 / PR #10 / CHANGELOG 1.0.6）。CHANGELOG 0.8.0 的「推理必须不抬」是当时的记录，不再当现行约束 | 推理请求同样传 `appVersion: zcodeVersionGatedAppVersion(credential)`（`lib/plan-client.js`）。编译期下限 `ZCODE_VERSION_GATED_MIN_APP_VERSION` = `3.19.0`。**不要把下限调低，也不要再写成「推理路径不抬」** |
| **版本门控下限是动态的** | 钉死常量会过期。营销侧已记录的抬升是 `3.14.3`→`3.16.3`→`3.17.2`。1.0.6 把编译期下限改为 `3.19.0`，依据是上面的**推理**消融，不是一轮新的营销测量 | 启动时从 `https://zcode.z.ai/` 首页 HTML 的 `releases/<x.y.z>/` 取最高版本抬高下限（`lib/version-probe.js`，**只抬不降**）。身份文本不在这次探测里更新 |
| plan 元数据只读按钮路径 | 投放改版后静默失效（少报额度、不发回执） | 递归扫描投送物（深度上限 8）——元数据镜像在 background.args / success_popup.hero.args 等多处 |
| `grant_units` 只取第一条 | 1024 活动两条 entitlement（3 亿+2 亿），**少报 2 亿** | 按 unit_type 求和（不同单位不混加） |
| 把插件派生的 `balance.pending` 当上游字段 | 上游 `billing/balance` **没有**顶层 `pending`；那是 `fetchBalance` 从 entitlements 算出的 | 领取记录只读 `data.plans[]`；「待生效」= `entitlements[].effective_at`（**秒**）> `server_time`（秒） |
| 活动名与模型名混用 | `plans[].name` 是活动名（ZCODE GLOBAL BUILD），`entitlements[].show_name` 是模型名（GLM-5.3-Flash） | 面板显示活动名取 `plan.name` |
| 领取成功后投放归零被当成「没活动」 | `marketing/touch` 对该账号 `deliveries` 变空 | 已领账号靠 `data.plans[]` 回填（前缀 `^zcode-v3-start-plan-`，避免把订阅 plan 拉进活动面板） |
| 自动领取轮询「从不运行」 | `ctx.timer.interval` **首轮要等满一个完整周期**才触发（默认 6 小时），期间 `lastRunAt` 恒 0 | 改为 **60 秒心跳**只做「到点了吗」判定 + 拨开关时立即跑一轮 |
| confirm 回执乱发 / 不发 | 失败时发 = 叫服务端别再投了（白丢机会）；不发 = 服务端重复投放（每轮烧 captcha） | **只在 `0`/`1003` 后发 `confirm`** |
| 自动领取不记已领集合 | 投放持续数天，每轮白烧 captcha 吃 1003 | `0`/`1003`/`1005` 终态码持久化（`auto-claim-state.json`） |
| `app_version` 脏值（含换行注入） | `Headers()` 抛 TypeError，整条请求未分类失败 | semver 白名单（`/^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/`） |

## 转发头对齐（0.8.0）

官方 GUI 的一次 `/v1/messages` 带 **18 个头**。此前只发 10 个，两个值不符：

| 头 | 官方 | 旧值 |
|---|---|---|
| `x-release-channel` | `production` | `stable` ✗ |
| `x-platform` | `win32-x64` | `win32` ✗ |

并缺 7 个官方每次都带的头：`x-title` / `x-os-version` / `x-zcode-agent` /
`x-session-id` / `x-zcode-session-type` / `x-request-id` / `x-zcode-trace-id`。

- 2026-10-23 上游升级 3.16.3 后 `405 + unusual activity` 在**所有**插件请求上稳定出现
  （跨账号、跨会话），官方客户端同账号同网络正常 ⇒ 当时把缺头当成首要指纹。
  1.0.6 的消融另有结论，别再为「200 零内容 / 静默确认」去试这些头：
  `x-zcode-query-source`、`anthropic-beta`、`metadata.user_id`、TLS 指纹都不是闸门
  （issue #9 / PR #10 / CHANGELOG 1.0.6）。18 头对齐仍然保留，它不是这次的根因
- `X-Session-Id` **每账号一个、进程内稳定**（⚠ 不能做成模块级常量：那会让池里所有账号
  共用一个 session id，上游可把多账号轮换关联成「同一会话」—— 没有任何真实客户端
  会产出这种关联）
- `X-Request-Id` / `X-ZCode-Trace-Id` 每请求新 UUID（官方语义）
- coding-plan 通道**不带** `HTTP-Referer`（zcode.z.ai 专属头，发到 api.z.ai 无意义）

## 凭据与业务码解析

- 业务码必须认**纯数字字符串**：`num()` 只认 number ⇒ 上游回 `{"code":"3012"}`
  时风控码整条丢失（`msg` 不含数字时连扫正文都救不回来）
- 读响应体必须整段包住：`fetch` 返回非 Response（自定义实现可能出现）时
  `response.text` 的**属性访问**就同步抛，`.catch` 挂不上
- `zai` 渠道登录的 access_token 在 `data.zai.access_token`（**通用第三方凭据分支**），
  不解析它 ⇒ 该渠道账号的 coding-plan 通道永久不可用（0.9.1 修）
## 会话标识生命周期

请求头中的 `X-Session-Id` 按设备标识和模块运行期随机密钥派生，同一设备在模块运行期保持稳定。无需维护不断增长的设备映射。模块重新加载或进程重启后会生成新的密钥。每次请求的 request ID 和 trace ID 独立生成。

## 推理响应大小限制

SSE 和 JSON 按上游实际收到的字节累计，单次响应默认最多 32 MiB。SSE 首部与后续解码共用预算，超过上限会取消读取并返回带有 `ZCODE_RESPONSE_TOO_LARGE` 的错误。首内容缓冲预算与此独立。

非成功 HTTP 响应体也使用相同的字节上限。响应超限直接结束请求，保留错误码，不触发账号重试、换号或额度标记。

首内容交接后，解码器仍负责在静默超时或读取失败时取消并释放上游，保留原始失败原因。

### 请求大小与上下文拒绝

三种入口统一在图片处理和协议转换后按最终 JSON 的 UTF-8 字节数检查 64 MiB 上限。超限或收到上游 HTTP 413 时返回 REQUEST_BODY_TOO_LARGE。上游上下文错误 1261 保留业务码，HTTP 200 包裹时转为 400。两类拒绝都不轮换账号，不标记额度耗尽。
