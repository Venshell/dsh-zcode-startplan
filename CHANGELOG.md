# Changelog

本文件记录**每次修复背后的宿主契约**。只看 diff 看不出「为什么不能改回去」，
所以把约束与症状一起写下来。

## 未发布 — 徽标点击弹出「账号用量」

输入框右下角的账号徽标原本只能看：圆环是已用占比，但看不出「已用多少 / 总共多少」。
现在点一下，徽标正上方弹出一个小面板，内容**与设置页账号卡片一模一样**：
「● 账号名 #序号 · 渠道」、进度条、「剩余 x/y · 模型 · 到期（还多久）」。

### 契约：`/routing` 新增 `usage`，未知一律 `null`

圆环只有 `usedRatio`，反推不出原值（0.2 可能是 2000/1万，也可能是 2000万/1亿）。
所以余额缓存（`balanceCacheEntryOf`）多存一份余额载荷的原值，
`/routing` 的 `preview` 与 `accounts[]` 每项带 `usage`：
`{ remaining, total, used, planName, expiresAt }`。

**`usage` 为 `null` 表示未知**：还没拉到、企业版（上游不下发数字）、余额接口失败、
账号没有任何额度桶（上游汇总成 `{ remaining: 0, total: 0 }`，那是「没查到桶」而不是
「额度为零」）。前端此时**不编数字**，而是按 `quota.usageUnknownReason` 说清原因。
余额接口失败后 `usage` 立刻回到 `null`，不保留上一次的原值，与面板「余额不可用」同一口径。

### `quota.usageUnknownReason`：未知的原因必须明确给出，不能反推

首版曾用 `quota.source` 反推：`source === 'upstream' && !usage` → 「企业版套餐不按 token 计量」。
这是错的。`source` 只表达**缓存状态**（`pending` / `failed` / `upstream`），
`upstream` 仅表示「余额拉到了」；企业版与「没有任何额度桶」的 `source` 完全相同。
实机表现：设置页明明有额度（剩余 30172035/100000000），弹窗却说企业版。

触发场景是**前端新、后端旧**：本插件装在 profile 的 `node_modules/` 下，而 DSH 的 HMR
把 `/node_modules/` 路径整体排除（改动既不热替换也不进 pending 列表），用插件管理重载
插件行只会重新执行 `apply()`，`import` 过的 `lib/*.js` 仍是 Node ESM 缓存里的旧模块。
于是旧 `/routing` 不带 `usage` 字段、`source` 却是 `upstream`，正好落进那个反推。
**换了后端模块必须重启宿主**，重载插件行不够。

现在 `usageUnknownReason` 在写入余额缓存时就算好（那是唯一同时握有
enterprise / remaining / total 的地方），随 `quota` 下发：
`pending`（还没拉到）/ `failed`（余额接口拿不到）/ `enterprise`（上游明确说企业版）/
`no-quota`（没有额度桶）/ `unavailable`（兜底）。前端只认这个字段：
后端没给原因时显示中性的「暂未取到用量」，**任何情况下都不再显示成企业版**。

### 弹窗的几条宿主约束

- **Portal 到 `document.body`**：徽标在输入框卡片里，卡片有 `overflow` 裁切与层叠上下文，
  弹窗若留在卡片内会被截掉。`react-dom` 取不到时降级为卡片内渲染。
- **位置在 effect 里量**：首帧先 `visibility: hidden`，量完再显示，避免闪在视角左上角。
  徽标靠右下角，面板默认向上弹，上方放不下才向下；左右夹在视口内，
  箭头始终对准徽标中心（面板被视口推离时箭头跟着偏移）。
- **hooks 全在早退之前**：徽标「未选中本插件模型」时返回 `null`，
  弹窗相关的 state / ref / effect 都声明在这之前，切换模型不会多调或少调 hook。
- **内容与设置页账号卡片同源**（实机反馈后重做，首版的「已用 120万 / 全部 300万」大字版已废弃）：
  标题行直接用 `zsp-row` / `zsp-dot` / `zsp-name` / `zsp-muted`，进度条**就是设置页那个
  `QuotaMeter` 组件**（画剩余占比、原值 `剩余 x/y`、带相对到期时长），不另写一份样式 ——
  抄的那份迟早会漂移。面板位置仍以徽标中轴对称弹在上方，内容本身左对齐（与卡片一致）；
  「刷新」是右上角的图标按钮，不挤内容行。「已用 x%」写进 dialog 的可读名称给读屏器
  （`QuotaMeter` 没有 progressbar 语义，这是唯一出口）。
- **`/routing` 补 `index / channel / enabled`**（`accounts[]` 与 `preview` 都带），供标题行使用。
  渠道名与 `zcode_jwt` 住在同一个 JSON 列里，而 `/routing` 用的是**脱敏**的 `pool.list()`
  —— 早期实现在那里读 `entry.credential?.login_channel`，永远是 `undefined`（zai 账号会被
  前端兜底显示成 bigmodel）。现在 `SqliteStore.channels()` 用 SQLite 的 `json_extract`
  在**数据库层**只取 `login_channel` 一个键：凭据不出库，2 秒轮询的脱敏接口也不必为此读进 jwt。
- **外部点击关闭不依赖事件时序**：监听挂在 `document` 的捕获阶段，先于 React 在根容器
  派发的 `onPointerDown` 执行。所以判定直接问 `buttonRef.current.contains(target)`，
  徽标自己的点击交给 `onClick` —— 否则点徽标关不掉、点外面第一次会被吞。
- **焦点**：打开时移进面板（Portal 在 body 末尾，键盘用户不必从文档末尾 Tab 回来），
  关闭时还给徽标；焦点已被用户移到别处时不抢。「刷新」用 `aria-disabled` 而非 `disabled`，
  busy 时不会失焦。
- **百分比文案**：≥10% 取整，<10% 保留一位小数，非零但不足 0.1% 写 `<0.1%`
  （`toFixed(1)` 会把它抹成「0.0%」，读成没用量）。

### 测试

`tests/client-panel.test.mjs` 的假 React 升级：`useRef` 返回稳定对象（`ref.current` 存得住）、
`useEffect` 按 deps 执行（没变不重跑，重跑前先跑上一轮 cleanup）、最小假 DOM
（`Node` 基类、收集监听器的 `document` / `window`、`activeElement`）、`fetch` / 定时器桩
（轮询 effect 被 flush 时不会留下真 interval 把进程挂住）。
新增用例覆盖：外部点击的时序、Escape、焦点进出、打开只多一次 `/routing` 读、
`usageUnknownReason` 五种文案（含「旧后端响应：无 `usage`、`source=upstream` 不得说成企业版」的回归）、
后端四种余额状态各自的原因字段、`total>0` 但 `used` 为 `null`（`Number(null) === 0` 的陷阱）、
`<0.1%` 与进位边界、busy 态、标题行（`zai` 不被兜底成 bigmodel / 无 `index` 不编「#0」）、
到期相对时长、dialog 可读名称里的已用占比、`/routing` 带 `index / channel / enabled` 且不带凭据字段。
「与设置页同源」的用例做法：用导出的 `QuotaMeter` 按卡片的方式渲染同样四个字段，
产物必须与弹窗里那段 `deepEqual`。
做过突变检验的用例：「外部点击」「不得说成企业版」「渠道映射清空」「照抄 `QuotaMeter` 的样子自己画条」——
还原旧实现它们都会变红。

## 1.1.0 — 多媒体处理方式、DSH 0.4.0-rc.1 激活修复与流式/工具调用正确性

### 多媒体处理方式

- 账号池面板新增「多媒体处理方式」五档偏好（持久化）：原样、官方策略、无损压缩（默认）、有损压缩、每次询问；插件与本地 API 共用同一项全局设置，管理 API 为 `GET/POST /api/zcode-start-plan/media-mode`。
- 「每次询问」时，ZCode 会话加入第一张图片后在账号用量左侧选择本次处理方式（全局浮层，不依赖输入栏）；选择前暂停文字编辑、追加图片与发送，原有草稿保留，选完不自动发送。同一条消息的所有图片共用本次选择、发送前可改选，删除全部图片或发送成功后下一条含图消息重新选择。单次选择经 `POST /api/zcode-start-plan/media-choice` 提交，不改写全局偏好。
- 两个 API 接口在「每次询问」下自动使用官方策略、不弹窗：图片最长边 2000 像素、单图最多 3.75 MiB、媒体预算 40 MiB，优先保留当前图片与较新的历史图片。处理只影响本次请求，不改原附件、不下载外链；缺失来源或必需字段的 HTTP 图片会被拒绝。
- 图片编解码改为有界实现（新增运行时依赖 `sharp`）：历史图片命中缓存时跳过整图解码与回编码；超过 32 MiB 的 PNG 经双入口回环验证逐像素保真。

### 兼容 DSH 0.4.0-rc.1（#32）

- 宿主 0.4.0-rc.1 把定时器服务从 `timer` 改名为 `std:timer`（`cordis-plugin-timer@1.4.0`），而插件把 `timer` 写在硬 `inject` 里，fiber 挂在 `pending (waiting for service: timer)`、整个插件不激活（1.0.13 宣称兼容 0.4.0 预发布时只核对了 `client.inject` 的宿主包，漏了 host 侧服务名；单测假 ctx 自带 `timer` 桩也守不住）。
- 定时器移出硬 inject，`std:timer` 与旧名 `timer` 都走可选注入、谁先出现用谁，两代宿主都能激活；都缺席时只丢每小时限流清理与自动领取轮询，模型接入不受影响。e2e 假 ctx 改为模拟 0.4.0-rc.1（只有 `std:timer`）作回归闸。感谢 HAN102300 的报告与根因定位。

### 对话与工具调用

- 宿主适配器、OpenAI 网关和本地 Anthropic 端点统一判断响应是否完整。上游只发出 `message_delta` 就断开时，即使已有停止原因，也会报告截断。正常的 `message_stop` 和带停止原因的完整消息仍可正常结束。
- 截断时先关闭宿主正在组装的内容块，再报告错误。两个 HTTP 入口的非流式请求返回 502，流式请求发送错误帧，OpenAI 网关不再补发成功用量和 `[DONE]`。
- 修复 OpenAI `image_url` 和本地 Anthropic URL 图片在请求转换时丢失的问题。文本、Base64 图片和 URL 图片按原顺序发送。
- OpenAI 网关按历史顺序匹配工具回执，剔除缺少调用、提前到达或重复的回执。完整消息中的内联调用会保留，已有参数分片时不会重复发送。
- 本地 Anthropic 端点正确拼接非流式工具参数，保留无分片时的内联对象。分片无法解析为对象时返回 502，避免用空参数执行工具。

### 连接、资源与账号

- 两个推理入口压缩前最多接收 128 MiB，图片处理与协议转换后按上游 64 MiB 限制检查最终请求；两入口共享 256 MiB 在途请求体预算（预占拒绝时排空输入并释放分块，预算满返回 HTTP 503），管理入口为 64 KiB。单请求超限返回 HTTP 413，上游上下文错误 1261 原样保留。
- 上游单次推理响应总量限制为 32 MiB，覆盖 SSE、JSON 和 HTTP 错误体。超限返回 `ZCODE_RESPONSE_TOO_LARGE`，不会因此重试、切换账号或标记额度耗尽。
- 客户端读取过慢时暂停读取上游，等待写缓冲排空超过 30 秒后断开。断开、超时或超限时及时释放读取资源。OpenAI 流式出口不再重复缓存已转发的正文和工具参数。
- 设备会话标识在模块运行期间保持稳定，移除持续累积的设备映射。本地端点令牌无法持久化时明确报告启动失败，避免重启后静默换令牌。仍可通过 `ZCODE_START_PLAN_TOKEN` 指定令牌。

### 测试与发布

- 修复基准脚本语法和资源清理，语法检查覆盖全部 Git 跟踪的 JS/MJS 文件。侧栏测试兼容 Windows CRLF 和 LF 换行。
- 测试汇总分列通过、失败、跳过、待办和取消。发布前加载真实附件宿主 `@deepseek-ai/dsh-attachment-local@0.4.0-rc.1`，运行 `npm test -- --require-all`，未完整通过时停止发布。
- 发布前同步插件版本，校验实际 npm 归档中的顶层版本和 `dsh.version` 均与标签一致，再发布同一归档。排除本地下划线开头的临时诊断探针。

## 1.0.14 — 修复 API 路径图片输入被静默降级为占位文本

`lib/anthropic-body.js` 的 `resolveImages()` 传给宿主 `attachments.readImageRequest(ref, target)` 的 target 用了错误字段名 `maxBytes`，而宿主 `ImageRequestTarget` 契约要求 `maxImageBytes` + `imageTargetBytes`；宿主抛 `INVALID_ATTACHMENT_REF` 被空 catch 吞掉，API 路径下每张图片都静默降级为占位文本。同一错误还有第二处：`lib/adapter.js` 的 `imageRequestTarget` 默认实现（CUA 截图链路直调）。两处均已修正（#30，感谢 346865538 的报告与修复 PR #31）。契约测试此前手写的宿主基类副本同样写错字段名，测试恒绿守不住线上契约，现已修正副本并补严格校验与真实宿主 `validateTarget` 回归用例；守卫只在未装宿主时 skip，宿主形状变更会响亮失败。测试 348/348 通过。

## 1.0.13 — 兼容 DSH 0.4.0 预发布

DSH 0.4.0-alpha.1 发布后，`@deepseek-ai/dsh-llm` 的 peer 上界 `<0.4.0-0` 排除全部 0.4.0 预发布，插件会被管理器判 incompatible-version 整包跳过。compat-watch 自动检测并放宽上界至 `<0.5.0-0`（#29），已核对 client inject 宿主包在 0.4.0-alpha.1 下均存在，装新版跑全套测试 346/346 通过。本次失败还暴露仓库未开启「允许 GitHub Actions 创建和批准 PR」，CI 分支推上去却建不了 PR，现已开启，后续 compat-watch 可自动建 PR。

## 1.0.12 — 左侧栏入口「ZCode 账号池」

新增左侧栏全局面板入口，账号池管理一步直达，不必再进插件详情页（#28，感谢 mojuan661 的贡献）。入口占宿主已声明的 `main` 与 `sidebar.panellist` 座位，locale 走可选作用域、每步注册独立 guard，宿主变更时最坏只是入口不出现，面板照常。测试 346/346 通过。

## 1.0.11 — 兼容 DSH 0.3.0 预发布

DSH 0.3.0-rc.1 下插件管理器报 incompatible-version 并整包跳过：`@deepseek-ai/dsh-llm` 的 peer 上界 `<0.3.0-0` 排除了所有 0.3.0 预发布。0.3 线破坏性变更仅 `@deepseek-ai/dsh-client-ui-rewind` 移除，本插件未引用该 API，故放宽上界至 `<0.4.0-0`（#25，感谢 Luckyre 的报告与兼容性分析）。测试 334/334 通过。

## 1.0.10 — 版本闸门抬到 4.2.0，静默丢弃时强刷官方版本并重试

测试 **334/334 通过**（1.0.9 是 326）。

### 症状

在 DSH 里选 ZCode Start Plan 的部分模型（例如 GLM-5.4）后，界面没有任何回答；
账号池状态正常（账号已启用、有权益、适配器已注册），也不报额度错误。
重启 DSH 也恢复不了（#22，感谢 Luckyre 的报告与脱敏 A/B 消融证据）。

### 根因：闸门抬高了，探测却只在启动时做一次

上游服务端把版本闸门（`app_version` / `X-ZCode-App-Version`）抬到了至少
`4.2.0`，而插件内置下限仍是全局 `3.19.0`、GLM-5.4 分模型 `4.0.0`。
低于闸门时上游返回 `HTTP 200 + {"code":0}` 空响应，客户端按零内容静默丢弃。

插件本来有官方版本探测（`lib/version-probe.js` 抓官方首页下载链接取最高版，
只抬不降），但它只在挂载时**异步**跑一次（`void ...then`，不 await）：

- 进程长跑期间闸门抬高 → 永远不会再探，重启前无法自愈；
- 启动探测恰好失败（网络 / 超时 / 首页改版）→ 整个进程生命周期沿用旧常量；
- 启动后头几秒、探测还没回来时发的请求 → 用旧下限吃静默丢弃。

同一环境、同一模型、同一账号的 A/B：下限 `3.19.0`/`4.0.0` → 空响应零输出；
下限 `4.2.0` → SSE 正常，首帧 5ms。GLM-5.3-Flash 同样受全局闸门影响
（抬到 4.2.0 后返回明确的余额不足业务码，说明闸门问题独立存在）。

### 修复

两层一起，缺一层都有洞：

- **内置下限抬到 `4.2.0`**（吸收 #23）：`lib/upstream.js` 全局常量
  `ZCODE_VERSION_GATED_MIN_APP_VERSION` 与 GLM-5.4 分模型 `minAppVersion`
  同步抬高。官方首页抓不到时也默认正确，marketing/claim 路径同样受保护。
- **失败时强刷重试**（#24）：推理返回静默丢弃（`head.silentDrop`，闸门未通过的
  明确信号）时，绕过 24h 缓存强刷官方版本页；下限真的抬高了，就同账号
  自动重试本次调用一次（零内容、未产出 chunk，重放安全；captcha 重新 mint；
  不打额度标记，钉定语义不变）。抓不到 / 没抬高则不重试、维持原有报错。
  并发失败合并为一次抓取；强刷无果后冷却 60 秒，过期后的下一次失败再试。
  正常调用不抓版本页，零额外开销。
- 新增 `CONTRIBUTORS.md`，致谢 issue 与 PR 贡献者。

marketing/claim 路径**没有**做失败重试：`marketing/touch` 投放为空与
「没分配到活动」同形，claim `1004` 在账号资格与客户端版本之间本身有歧义，
且 claim 重试需要新的一次性 captcha —— 没有干净的闸门信号可安全重试。
抬高后的运行期下限会在这些路径下一次自然调用时生效。

### ⚠ 不要改回去

- **不要把强刷改回只靠启动预热。** 启动探测是尽力而为：失败一次、或进程
  长跑期间闸门抬高，旧下限就会一直错下去。失败当下才是要最新版本的时刻。
- **失败强刷必须绕过 24h 缓存。** 启动时探到的版本可能已经过期，
  吃缓存等于拿旧答案重试，必然再吃一次静默丢弃。
- **只在下限真的抬高时重试，且全调用只重试一次。** 没抬高还重试是重放
  同一个必失败的请求；抬高后仍静默说明问题不在版本（身份块等），
  再刷再试只会打首页 + 重放。
- **不要因为探测失败改掉原始错误。** 抓不到版本只能意味着「不重试」，
  静默丢弃的报错必须原样抛出，不能换成一个探测错误。
- **并发合并与 60 秒冷却不能删。** 版本页约 280KB；闸门抬高会让一批
  在途请求同时吃静默丢弃，各抓一遍就是把官方首页打成热点，
  还给每次失败叠加最长 8 秒等待。
- **不要把内置下限调回去，也不要只靠它。** 常量是已知闸门的兜底，
  迟早再过期；强刷是未知变化的自愈。只留一层，另一层的洞还在。
- **非闸门失败不要触发抓取。** 额度、captcha、网络、余额失败抓版本页
  没有任何收益，只加延迟。

## 1.0.9 — 权益接口抖一下，模型就从选择器里「掉」且不恢复

测试 **326/326 通过**（1.0.8 是 321）。

### 症状

宿主启动时 `billing/balances` 抖一下（429 / 空壳都算常态），模型选择器里
权益-only 的模型（GLM-5.4 这类目录里没有的）就**整个消失**，且**重启前不再回来**
——而账号里明明还有额度，统一选号 `probe --model GLM-5.4` 也能正常出词。

### 根因：失败与空被压成同一个值

`fetchEntitledModels` 在 1.0.8 把两种情况都返回 `[]`：

```
billing 这次没取到（临时）  → []
这账号确实没有权益桶（真相）→ []
```

而调用方只看到「空」，无法分辨。于是 `assemble` 把「缺了权益那一路的缩水目录」
当成**完整结果**缓存满 `modelCacheMs`（默认 10 分钟）。更麻烦的是 UI 只在
`llm/adapters-updated` 广播时才重拉 `listModels`，缓存一旦写进去，UI 吃到的就是
那份缩水目录，它自己不会再来问第二次。

### 修复

- `fetchEntitledModels`：**取不到 → `undefined`**；「成功但没桶」才是 `[]`。
- `resolveModelCatalog`：新增 `entitledOk`（`entitled` 仍是数组，CLI/状态工具不必到处判空）。
- `assemble.loadModels` 的缓存策略抽成 `model-catalog.js` 的纯函数 `planCatalogCache`：

  | 权益 | 已有完整缓存 | 结局 |
  |---|---|---|
  | 取到 | — | 覆盖缓存；id 集合变化才广播 |
  | 没取到 | 有 | **保留旧值**（旧但完整），只刷新时间戳节流重试 |
  | 没取到 | 无 | 兜底表把权益-only 模型补回来，标 `degraded` → **TTL 缩短到 60s** |

  降级缓存短命是**自愈**的关键：60 秒后下一次 `listModels` 就会重试 billing，
  上游一恢复即补回权益-only 模型，不需要重启宿主。
- 状态工具新增 `modelsEntitledOk`（`false` = billing 没取到，而不是没有额度）。
- 目录变化改用 `ctx.llm.emitAdaptersUpdated?.()` 而不是 `syncAdapterRoutes()`：
  后者是 `handle.replace()`，宿主 `commitRoutes` 每次都**无条件**广播并先摘后装
  全部路由；这里要的只是「通知 UI 重拉目录」。

### ⚠ 不要改回去

- **不要把「取不到」并回 `[]`。** 失败是临时的，空是真相，混用 = 把临时故障
  当成永久事实缓存起来。
- **判据必须是「权益取到没有」，不是「比缓存少了几个 id」。** 后者在**冷启动**
  （缓存为空）时恒不成立 —— 而那正是最常见的触发场景（宿主刚起来、billing 抖一下）。
  1.0.8 的同类守卫就栽在这里：它只在「缓存里已有 id 消失」时才生效，冷启动整条失效。
- **降级缓存必须比完整缓存短命。** 否则上游恢复了也没人去重试。
- **不要用 `syncAdapterRoutes()` 做「目录变了」的广播。** 它是换路由，不是通知。

## 1.0.8 — 思考档位从未到达上游 + GLM-5.4 元数据实测 + 迁移提示路

本版四组独立修复，测试 **321/321 通过**（1.0.7 是 306）。

### ① 用户选的思考档位**从来没有到过上游**（最严重，纯静默降级）

`buildUpstreamBody` 从头到尾不读 `options.reasoningEffort`。宿主 `dsh-llm`
把它放在 call config 里（`LlmCallControls.reasoningEffort`）→ `resolveCallWithInfo`
校验它必须落在模型声明的 efforts 内 → 并入 dispatch options → `forAdapter` 原样
透传 → `adapter.stream(options)` 确实收到了。于是链路是：

```
用户选「max」 → 宿主校验通过（元数据里声明了 max）→ 上游收到**没有 effort** 的请求
             → 按上游默认档位出词
```

UI 显示已切档、实际生成完全没变，且不报任何错。

这条在 `AUDIT-2026-10-24.md` 里是 **P2-3**（「需实测后修，不要凭猜测发送」）。
更麻烦的是提交 `c8f26c5` 的消息声称做了 `output_config.effort` 映射，diff 里
却没有 —— `git log -S"output_config" --all` 全历史为空，`git show c8f26c5:lib/anthropic-body.js`
里也搜不到。所以这个字段**从实现至今一次都没发出去过**，而消息记录让人以为修过了。

**wire 形态是上游自己给的，不是猜的**：目录 `builtinModels[*].reasoning.levels[key].anthropic.set`
就是官方客户端会发的内容：

```json
"max": { "anthropic": { "set": [ { "path": ["output_config","effort"], "value": "max" } ] } }
```

2026-12-05 对 GLM-5.4 实测（同一道行程题，每档跑两次）：

| effort | thinking 字符数 | 输出 tokens |
|---|---|---|
| 不发 | 437 / 557 | 237 / 323 |
| `none` | **0 / 0** | 78 / 26 |
| `minimal` | 0 / 0 | 89 / 26 |
| `medium` | 0 / 243 | 129 / 169 |
| `max` | 384 / 578 | 223 / 228 |

⇒ 形态正确；`none` / `minimal` 确实把思考关掉，`high` 以上才有 thinking。
经 `ZcodePlanClient` 的端到端复验：`none` → 149 字符、`max` → 209 字符。

修复：
- `anthropic-body.js` 新增 `effortWireFields(effort)`：七档白名单 + 大小写/空白
  归一，**未知档位一律不发**（宁可让上游用默认，也不把脏值透到 wire）；`buildUpstreamBody`
  在出口 `Object.assign` 进 body。
- **两个**出口的逆向映射都补上（它们不是同一份实现，只补一处会变成「一个客户端
  能切档、另一个切档无效」）：
  - `local-endpoint.js`（Anthropic 形态）读 `output_config.effort`；
  - `openai-gateway.js`（OpenAI 形态）读 `reasoning_effort`。

### ⚠ 不要改回去

- **不要删 `effortWireFields`。** 模型元数据声明了 efforts、宿主校验也通过，
  所以档位失效是**完全静默**的：没有报错、没有日志，只有「感觉模型不太思考」。
  这类缺口只能靠这条映射本身兜住。
- **不要加 `thinking` 兄弟字段。** 实测 `thinking: {type:'disabled'}` 之类会被上游
  `1210` 拒。只发 `output_config.effort`。
- **不要只改一处逆映射。** 两个端点是两份独立实现，`chatbox 502`（网关）与
  `pi-ai 回落`（local-endpoint）走的是不同代码路径。

### ② GLM-5.4 的元数据：只能硬编码，但每个值都是实测的

上游**有** `GET /api/anthropic/v1/models`（bigmodel 与 z.ai 都有），返回 13 个模型
含 `glm-5.4`（2026-11-23 发布）—— 但它只给 `id / display_name / created_at`，
**没有**上下文、max_tokens、vision、思考档位，且要 API Key（我们手里的 `zcode_jwt`
和 `bigmodel_access_token` 过去都是 401）。`client/configs` 里 GLM-5.4 只出现在
`draftModelMigration.targetModelId`，`builtinModels` 只有 5.3 系（换
`app_version` 3.19.0→5.0.0 内容**一字不变**）。

⇒ 元数据无处可拉，只能写兜底表。1.0.7 写的三个值是**保守猜测**，本版全部替换成实测：

| 字段 | 1.0.7 | 1.0.8（实测） | 判据 |
|---|---|---|---|
| `supportsImage` | `false`（猜） | **`true`** | 渲染数字图：图「7」→答 7、图「3」→答 3；纯文本问同一问题时它明确说「我看不到图片」 |
| `reasoningLevels` | `['low','high','max']`（抄 5.3） | **七档全收** | 七档逐一出流，thinking 量随档位变化（见上表） |
| `maxTokens` | `128_000` | `128_000`（不变） | 服务端上限是 **131072**：`max_tokens=200000` 回 `1210 限制数值范围[1,131072]` |
| `contextWindow` | `1_000_000` | `1_000_000`（不变） | 破坏前缀缓存后二分：**966238** tokens 通过，再往上 `1261 prompt is too long` |
| `minAppVersion` | `4.0.0` | `4.0.0`（不变） | 3.19.0 / 3.20.0 都静默丢弃，4.0.0 出流 |

⚠ **视觉的判据要认清**：纯色块问「什么颜色」它答错过（红→空、蓝→红、绿→黄），
那是猜的，不能当依据。只有「同一问题换图、输出随之改变」才算真视觉。别用颜色题复验。

⚠ `maxTokens` 写 128000 而不是 131072：与官方目录里其他模型的
`maxCompletionTokens` 对齐。**别再往上写** —— 超过 131072 上游直接 `1210` 拒单。

⚠ 这两条本次**没能复验**：GLM-5.3 / 5.3-Flash 的视觉能力（它们的额度全部
`1005 余额不足`，只有 5.4 有 1 亿）。目录声明 `GLM-5.3-Flash` 有 vision、
`GLM-5.3` 没有，沿用 0.4.3 的实测结论。

### ③ 新增第三路模型来源：`draftModelMigration`

1.0.7 的生效目录 = 目录 ∪ 权益。但权益那一路会**失败**（429 / 余额接口空壳 /
该账号还没领到那份额度），那时新模型整个从选择器消失 —— 用户明明能对话却选不到。

官方客户端下发「最新旗舰模型已上线」的迁移提示，这是**目录里唯一能读到 GLM-5.4
的地方**：

```json
"draftModelMigration": {
  "notice": { "zh-CN": "最新旗舰 GLM 模型已上线！" },
  "sourceModelIds": ["GLM-5.3-Flash", "GLM-5.3"],
  "targetModelId": "GLM-5.4"
}
```

- `upstream-api.js` 新增 `fetchMigrationHintModels`（只认 `targetModelId`：
  `sourceModelIds` 是**被迁移走的旧模型**，当可用模型会凭空多出已下线的 id）。
- `mergeModelSources` 新增 `hinted` 参数，权威序 = 目录（完整元数据）→ 权益（余量）
  → 提示（只有 id）。目录收录后其元数据自动压过兜底值。
- `cli models` / 状态工具新增第三路视图（`migrationHintModels`）。
- `resolveModelCatalog` 接受 `fetchImpl` 注入（此前没有，测试会打到真实上游）。

### ④ 目录解析不该为余额接口的抖动白等 4.5 秒

`fetchBalance` 对 429 / 空壳 / 网络错误要试 3 次、间隔 1.5s + 3s —— 那是
「余额卡片必须显示真数」的语义。但模型目录只想知道「有哪些模型」，余额抖一下就让
用户多等 4.5 秒（甚至超过宿主 `listModels` 预算）纯属浪费。

`fetchBalance` / `fetchEntitledModels` 新增可选 `{ attempts }`，目录路径传 **1**。
面板与 CLI 的所有调用方不传，保持 3 轮。测试把这条钉住（`model-sources.test.mjs`）：
命中 429 时目录必须在 ~0ms 返回而不是 4.5 秒后。

## 1.0.7 — 模型目录只看 builtinModels，权益-only 模型（GLM-5.4）永远选不到

本版含两组独立修复：**模型目录合并权益来源 + 分模型版本闸门**（下文第一组），
以及**余额失败的重试与退避缓存**（末节「同版附带」）。测试 **306/306 通过**。

### 根因（2026-12-05 实测）

上游**两个端点各自说一半**：

```
client/configs → builtinModels   「客户端认识哪些模型」：GLM-5.3, GLM-5.3-Flash
billing/balances → show_name     「这个账号实际能用哪些模型」：GLM-5.4
```

插件 1.0.6 及之前只按目录建模型列表，且 `assemble.loadModels` 用
`config.models`（默认 `['GLM-5.3-Flash','GLM-5.3']`）对目录**再求一次交集**。
结果：上游给每个账号发了 1 亿 GLM-5.4 权益，模型选择器里却**永远没有它** ——
既不在目录里，也不在配置白名单里。权益是可用性的真话，目录不是。

同时发现**版本闸门是分模型的**：GLM-5.4 在 3.19.0 下被「200 + code:0」静默
丢弃，≥ 4.0.0 才出流（同版本下 GLM-5.3-Flash 正常，四号全部 pong）。
1.0.6 的全局下限对老模型够用，对新模型不够。

### 修复

- `model-catalog.js` 新增 `mergeModelSources`：生效目录 = **目录 ∪ 权益**，
  权益-only 的 id 从兜底表补元数据；`config.models` 显式数组仍是白名单
  （交集为空回退全量，与旧语义一致）。
- `config.models` 默认改 **`'auto'`**（跟随上游全集）。旧配置里的显式数组
  不受影响；没写过的 profile 直接拿到 GLM-5.4。
- `upstream-api.js` 新增 `fetchEntitledModels`（权益桶 → 模型 + 余量，同名求和）
  与 `resolveModelCatalog`（一次拉两路 + 合并），CLI / 状态工具 / 宿主共用。
- `upstream.js` 兜底表补 GLM-5.4（`minAppVersion: '4.0.0'`）；新增
  `modelMinAppVersion`；`zcodeVersionGatedAppVersion` 支持**分模型**下限，
  推理请求按模型抬版本，老模型请求头不变。
- 可见性：CLI 新增 `models` 命令（两路来源 + 生效目录并排），
  `probe` 改用生效目录校验（否则 GLM-5.4 会被判「未知模型」），
  状态工具新增 `upstreamCatalog` / `entitledModels` / `modelsConfig` 三路视图。
- CLI（probe/claim/status/models）独立运行时也抬版本下限：宿主有 assemble
  挂载流程，CLI 没有 —— 不补的话 CLI probe 一直用编译期常量，而全局闸门
  已被官方再次抬高（2026-12-05：3.19.0 → 官方最新 4.1.2 之间，3.19.0 开始
  静默丢弃）。

### ⚠ 不要改回去

- **不要把生效目录改回「只看 builtinModels」。** 上游目录与权益**不同步是常态**
  （新模型先发权益、后进目录），交集会永久挡住新模型。
- **不要把 `config.models` 默认改回数组。** 数组一旦写死，下一个新模型重演本例；
  要藏模型请显式设数组（白名单语义保留）。
- **不要删 `minAppVersion`。** 「3.19.0 全局够用」只对 3.19.0 时代的模型成立；
  新模型的版本闸门跟着模型走，静默丢弃不报错，没有这条只会变成
  「权益明明有、对话总是空」的无头案。
- 兜底表的 GLM-5.4 `supportsImage: false` 是**保守值**（目录未收录、vision 未知），
  不是断言；上游目录哪天收录了 GLM-5.4，以目录为准自动覆盖。

### 同版附带：余额失败会重试，但失败仍是「不可用」

429、401、HTTP 200 缺 `data` 时 `fetchBalance` 最多试 3 次（间隔 1.5s、3s，再加最多
250ms 抖动 —— 面板按账号并行拉取，固定间隔会让重试同时落地、把 429 再打满一次）。
第一次失败、随后成功的，用真实余额。三次都失败仍返回 `undefined`（`data: null`、非对象、
以及没有 `balances` / `plans` / `displayMode` 的 `{}` 同样重试，不在 `displayMode` 上抛出）：
面板显示「余额不可用」，CLI 走失败文案。`balances: []` 和真实用尽的桶仍是剩余 0。
网络错误也重试；三次都抛错才把最后一次错误抛出。已领计划走同一套重试，耗尽后仍是空 Map。

`/balance` 拿到 `undefined`（或抛错）时把共用缓存写成 5 分钟失败退避，并盖掉 60 秒内的成功记录
（否则卡片已是「余额不可用」、徽标还显示刚才的额度）。`/routing` 后台刷新按账号 id 另取凭据，
响应里仍然不带凭据；没有凭据就直接记失败，不去打上游。拿不到余额时**不动**到期缓存 ——
一次限流不该把「快过期先用」的排序清掉。

`billing/balance`（余额与已领计划）带 `?app_version=4.0.0`，否则上游会藏起一部分 plan（含 Start Plan `0817`）。
自动领取把 `1004` 记成 6 小时冷却而不是每个 tick 重烧 captcha（它不是终态：投放范围会变），
记录形如 `{ code, at, until }`，到期即丢弃重探；日志写明已记冷却。状态工具的 `stats` 因此
拆出 `terminalCount` / `cooldownCount`，`seenCount` 仍是两者之和。

面板时刻固定 24 小时制（`hourCycle: 'h23'`）。不写的话跟随系统区域，en-US 会把 23 点显示成 `11:00 PM`。

#### ⚠ 同版附带的约束

| 约束 | 原因 |
|---|---|
| 失败路径**禁止**返回 `{ remaining: 0, total: 0 }` | 空壳会被面板、CLI 与 `/routing` 缓存写成「剩余 0」并关掉 5 分钟退避 —— 1.0.1 已因同一形态修过一次 |
| `1004` **不得**并入终态集合 | 终态集合会让该 planId 永不再试，错过后来扩到本账号的投放 |
| 拿不到余额时**不得**改写 `noteExpiry` | 失败不是「已用光」，清零会打乱「快过期先用」的取号顺序 |

## 1.0.6 — issue #9 / PR #10：推理端点版本闸门（静默确认）被误判成额度用尽

### 根因（抓包消融，230 会话 / 522 文件）

上游对推理端点有**两道独立闸门**，必须同时满足才真正处理请求：

```
闸门 1  版本   x-zcode-app-version ≥ 3.19.0
        3.14.3 / 3.18.2 → HTTP 200 + 恰好 64 字节 {"code":0,"msg":"","logid":"…"}
                          （静默确认：收下请求、回 code:0、什么都不做）
        3.19.0 / 4.0.0  → 200 text/event-stream

闸门 2  身份   system 首块逐字节等于当前官方原文
        [S0,S1] 200 / [S0,S1+尾巴] 200
        少 1 尾字符、中间改 1 字符、前置垃圾 → 405 + 3012
```

1.0.5 同时踩中两道：身份文案是旧版 **42** 字符
`"You are ZCode, an interactive coding agent"`，推理版本又固定 `3.14.3`
（正好落在静默丢弃区间）。于是每次对话都「200 但零内容」，再被「零内容」
启发式两次升级成当日硬标记 → 用户看到「当前请求的额度已用尽」，
而账单 `available_units` 是满的。

旧结论「推理路径 3.14.3 可用」是在**没有官方 system 块**时取的 —— 那时
`3012` 掩盖了版本闸门，所以只看到「版本低也能过」。

### 修复

- `anthropic-body.js`：首块改官方 35 字符
  `"You are ZCode, an interactive agent"`，稳定段换官方 1229 字符原文。
- `upstream.js`：`ZCODE_VERSION_GATED_MIN_APP_VERSION` `3.17.2` → `3.19.0`。
- `plan-client.js`：推理请求传 `appVersion: zcodeVersionGatedAppVersion(credential)`；
  新增 `silentDrop` 短路 —— **不打额度标记、不换号**（换号同样静默），
  直接抛 `PROVIDER_ERROR` 并指明是版本/身份闸门。
- `sse.js`：新增 `isSilentAck()`，把 64 字节静默确认从「零内容」里分离。
- `plan-client.js`：零内容分支补 `lastSwitchReason = 'timeout'`（issue #9）。
  该分支此前**从不赋值**，终态落到 `lastSwitchReason === 'none'` → `quota`，
  被宿主硬编码成「当前请求的额度已用尽」。

### 网关与分发 key（同版附带）

- **修复 Chatbox 每次对话 502**（`openai-gateway.js`）：`planClient.call` 交出的是
  上游 SSE 事件（`{event, data}`），网关原先把 SSE 原样送进 OpenAI 折叠器，
  认不出 `finish` → 客户端收到 `upstream stream ended before finish`。
  宿主对话走 adapter 里的翻译器，网关此前漏了这一步；现在同样用
  `AnthropicStreamTranslator` 译成 DSH chunk 后再折叠。
- `/v1/models` 兼容尾斜杠、`/models`、baseURL 已带 `/v1` 再拼一次的路径；
  新增 `GET /v1/models/{id}`。模型条目补 `permission` / `root` / 非 0 `created`，
  缺这些字段时 Chatbox 一类客户端会把 200 响应当成空列表丢掉。
- **分发 key 新签发格式 `sk-` + 48 位 hex**（`distribution-keys.js`）：
  OpenAI 客户端普遍只认 `sk-` 前缀，且会拒掉 token 里的 `_` / `-` 字符。
  **已发出的 `zsp-` key 仍按原文鉴权**，不做改写迁移。
- **OpenAI 网关可选监听局域网**：面板「开发：局域网」开关 /
  `config.openaiGateway.lan`（默认 `false` 只绑 `127.0.0.1`，写入后随重启生效，
  监听 `0.0.0.0`）。分发 key 鉴权不变，不因监听面放宽而放开。
- 登录发起失败从裸抛改为 `502` + 记录（只记授权地址的站点与路径，
  query 里的 state 不进日志）；轮询 404 留痕；状态工具注册失败降级为 warn。

### ⚠ 不要改回去

- **不要把版本下限调低。** 低版本不是「兼容性更好」，是**必然静默丢弃**。
- **不要「放宽」身份块匹配**（比如只检查前缀、允许近似）。实测少 1 个字符
  就 405，判据是逐字节。
- **不要把 `silentDrop` 并回零内容分支。** 静默确认不是额度问题，一旦走
  观察窗/当日标记，面板余额与对话结论会永远矛盾 —— 那正是这个 bug 的形态。
- 身份文本会随官方版本演进（3.x → 4.0.0 已变）。`assemble.js` 挂载时会
  用 `fetchLatestClientVersion()` 把版本下限抬到官方最新，但**身份文本需要
  人工同步**；官方发版后若突然大面积 3012，先比对首块原文。
- 顺带确认（别再花时间试）：请求头不是闸门（`x-zcode-query-source`、
  `anthropic-beta`、`metadata.user_id`、TLS 指纹都无关）；`cache_control`
  加在官方块上不影响闸门。

## 1.0.5 — issue #7：system 块数超 3 即 3012，改发 2 块给外部 fetch 包装器留余量

### 根因（报告者实测，issue #7）

上游对 `system` **数组长度**有硬上限 **3 块**：第 4 块无论内容必 `405 + 3012`。
插件原发 3 块（cliPrefix / stable / `# Environment` + caller 追加）直连 200，
但若 profile 里同时装了包装 `globalThis.fetch` 的插件（实测元凶
billion-context 0.1.216，对 `/messages` 注入一段「Compression Philosophy」system），
转发时被追加一块 → 4 块 → 必然 3012。**插件侧日志全是正常的** —— 它记录的是
交给 `#fetchImpl` 的字节，包装器在这之后运行；`bin/cli.mjs probe` 也不经过宿主
fetch 链，probe 通 ≠ 宿主对话通。所以「身份块齐全、日志正常、上游却 3012」
这第三种触发方式（前两种见 issue #6 / #5）此前极难排查。

### 修复

- `buildZcodeSystemBlocks` 改为**只发 2 块**：block[0] = cliPrefix（独占，
  准入判据是「以身份块开头」），block[1] = stable + `# Environment` + caller
  system `\n\n` 合并。2 块直连 200；被包装器追加 1 块后正好 3 块，仍 200。
- 新增 `clampSystemBlocks`（`MAX_SYSTEM_BLOCKS = 3`）在 `buildUpstreamBody`
  出口兜底：超过 3 块时把溢出并入最后一块（cache_control 跟最后一块走）。
  防御调用方拿到 body 后自行追加块的路径。
- 文档 `docs/upstream-protocol.md`：消融矩阵补「4 块 → 3012」「2 块 → 200」
  两行，新增「第三方 fetch 包装器会让发出去的 ≠ 日志里的」一节。

### ⚠ 不要改回去

看似「更官方」的 3 块形态（stable / Environment / caller 各一块）在没有包装器时
也 200，但它把余量用满 —— 任何 fetch 包装插件都会把请求推过上限，且插件侧
无任何可见症状。2 块不是风格选择，是给宿主 fetch 链上不可控的第三方留的余量。
报 3012 时若插件日志显示 3 块以内，先查有没有包装 `globalThis.fetch` 的插件。

## 1.0.4 — issue #6 的三个真实缺陷：imageRequestTarget / probe 误报 / last_error 不清

issue #6（0.2.2-rc.3 全链路核对）确认的三个**与宿主版本无关**的缺陷，
外加两个顺带发现。0.2.2 特有行为变化：无（`peerDependencies` 已覆盖）。

### 缺陷 1：CUA 截图必崩 `TypeError: adapter.imageRequestTarget is not a function`

- **症状**：装了 CUA / 截图类工具、把模型切到 `zcode-start-plan/GLM-5.3-Flash`
  后，截图动作必崩。纯文本对话不受影响 —— 所以日常用起来完全隐蔽。
- **根因**：`LlmAdapter.imageRequestTarget` 自 0.2.1-rc.3 起就存在，基类默认实现
  `{ width, height, maxBytes: image.bytes }`，宿主转发**没有可选调用保护**；
  唯一调用方是 `@deepseek-ai/dsh-cua`。本插件 `toModelInfo` 对
  `supportsImage !== false` 的模型默认声明 `['text', 'image']`（兜底表里
  `GLM-5.3-Flash` 就是 `supportsImage: true`），而两个适配器补齐了
  `prepareCall` / `imageRequestPricing` 等直调方法，**漏了它**。
- **修复**：模块级 `imageRequestTargetDefault`（与宿主基类默认实现逐字同形），
  两个适配器各挂一个方法；顺带补齐 pi-ai 适配器缺的 `resolveModel`
  （宿主 `resolveModelInfoFor` 同样直调无保护）。
- **守卫**：新增 `tests/adapter-contract.test.mjs`，锁定宿主直调方法清单。

### 缺陷 2：probe 对 thinking-first 模型恒显示「流里没有文本」

- **症状**：`node bin/cli.mjs probe` 输出「✓ 全链路通过 + 回复：（流里没有文本）」，
  看着像失败、实际链路通。GLM-5.3-Flash 现在先吐 `thinking` 块，正文可能为空。
- **修复**：probe 分轨累加 `text_delta` 与 `thinking_delta`，回复行按
  「正文优先、thinking 兜底（标注「只有 thinking，无正文」）」展示。
  真实对话不受影响（`sse.js` / `stream-translator.js` 本来就认 thinking）。

### 连带发现（缺陷 2 排查时）：probe 从来只读了 head 段事件

`readContentHead` 的续流解码器在 `result.decoder` 上；probe 原来读
`result.head.decoder` 恒为 `undefined`（`head` 是已缓冲事件数组，没有该字段），
超过 head 缓冲的内容从未被收集。已改为读 `result.decoder`。

### 缺陷 3：`last_error` 只写不清，status 输出自相矛盾

- **症状**：账号额度恢复后 `status` 同时输出「剩余 98.7%」与
  「最近错误：额度用尽（1005）」两行互相打脸的数字；面板红字也一直挂着。
- **根因**：`pool.noteError` 只写不清，调用点全在失败分支；`reset` 只清
  `model_rate_limits`。
- **修复**：新增 `pool.clearError`（落库 **NULL** 而非空串，读回 `undefined`
  让 status 的真值判断自然不打印）；`plan-client` 在**真实命中**后调用
  `clearError?.()`。失败路径不动（错误文案必须留给面板/status）。
  手动「清除限流」入口（`manage-routes`）本就用 `noteError(id, '')` 清文案，两者等价。
- **测试**：命中即清 / 失败不清 / NULL 读回语义 / 幂等不抛，4 个用例。

### 连带发现（跑全量测试时暴露）：e2e 的版本探测真发外呼，污染 upstream 测试

`apply()` 挂载时探测官方最新版本（`lib/assemble.js`），探测结果写入模块级
运行期门控且不恢复。官方已发 3.18.2 > 内置常量 3.17.2，于是按文件序执行的
`upstream.test.mjs` 断言「初值 = 编译期常量」开始随机失败。修复：
e2e stub 掉 `zcode.z.ai` 的 fetch（测试进程不许有外呼），upstream 门控
测试开头 `resetGatedMinAppVersion()` 防御顺序变化。

### 顺带：README 宿主要求更新 + `check:compat` 脚本

0.2.2-rc.3 已全链路实测通过（issue #6 报告人的核对结论），README 的
「已实测」范围更新为 `0.2.1-rc.3 ~ 0.2.2-rc.3`；`scripts/check-compat-rc3.mjs`
依赖 cwd 下的 `.tmp-dsh-extract-full`（需手动解 asar），登记成
`npm run check:compat` 并在 README 说明，避免「直接跑就报错」。

### 风控（issue #6 第六节）的两个落点

第六节的实证结论：3012 是**请求形状指纹**问题——同账号同时刻，手写 fetch
（无身份块）405 + 3012，带 cliPrefix+stable 的 200。已落到两处：

1. **`docs/upstream-protocol.md`** 新增「3012 的消融矩阵与请求形状指纹」小节，
   记录三级消融表与推论（准入判据必须长在 `buildUpstreamBody` 结构里，
   任何新上游路径都要过这条组装管线；换号救不了形状不变的 3012）。
2. **`lib/openai-gateway.js` 的 system 丢弃缺陷**（顺着这条结论排查发现）：
   `toGenerateOptions` 把 `role:'system'` 映射成消息，而 `buildUpstreamBody`
   过滤所有消息级 system、只认 `options.system` ⇒ OpenAI 客户端（Codex/Cline 等）
   的 system prompt 被静默丢弃。准入不受影响（身份块是结构性注入的），但
   「模型完全不遵循客户端人设」的根源就是它。现在多条 system/developer 消息
   按序折叠进 `options.system`，经 `buildZcodeSystemBlocks` 追加在官方身份块之后。
   （pi-ai 的 `local-endpoint` 路径本来就保留 `body.system`，无此问题。）

## 1.0.3 — 纯文档版：README 补「宿主要求」

代码零改动（与 1.0.2 同一份实现），只把**宿主版本要求**写进 README 安装章节：

```text
DSH desktop 0.2.1-rc.3 ~ 0.2.1-rc.5（已实测）
peerDependencies 覆盖到 0.2.2（含预发布），更高版本原则上兼容
```

此前读者只能从 `peerDependencies` 的 semver 区间反推「我该装哪个宿主」，
而那串区间是**给 npm 解析用的**（为兼容 0.2.x 各预发布元组刻意放宽），
不等于「实测过的组合」。这两件事必须分开写：区间说「不会装不上」，
实测清单说「跑过」。

> ⚠ 后续每个版本都应同步更新实测清单（0.2.1-rc.3 → rc.5 → 0.2.2-rc.3 …），
> 但与 peer 区间**分开维护**：区间放宽是为了兼容，不是宣称已验证。

## 1.0.2 — 活动列表为空：版本门控动态化 + 领取链路三处修复

完整排查记录见 [`docs/claim-forensics-2026-11.md`](docs/claim-forensics-2026-11.md)。

### 症状

面板活动列表为空（或只有一行无名灰字），官方 ZCode 客户端却能正常看到并领取；
直接 claim 返回 `1004 no permission`；领完按钮不变灰；自动领取拨盘开着但从不生效。

### 根因（按重要性）

1. **版本门控被服务端抬高**：`X-ZCode-App-Version < 官方当前版本` 时
   `marketing/touch` 恒返回 `deliveries: []`，与「本来没活动」同形。
   实测消融（同账号同 `device_mid`）：`3.16.3` → 0 条，`3.17.2` → 1 条。
   门控已抬高两次（`3.14.3` → `3.16.3` → `3.17.2`），钉死常量必然过期。
2. 领取记录只扫了错误的字段位置（把插件自己派生的 `balance.pending`
   当成上游数组；实际上游只有 `data.plans[]`）。
3. `ctx.timer.interval` **首轮要等满一个完整周期**才触发，自动领取在
   「默认 6 小时」内一次都不跑（`lastRunAt` 恒 0）。

### 修复

| 位置 | 改动 |
|---|---|
| `lib/version-probe.js`（新增） | 从 `https://zcode.z.ai/` 首页 HTML 的 `releases/<x.y.z>/` 提取最高版本；24h 缓存、8s 超时、失败返回 undefined 不抛 |
| `lib/upstream.js` | 门控下限改为运行期可变：`setGatedMinAppVersion()` **只抬高不降低**；`zcodeVersionGatedAppVersion()` 读运行期值 |
| `lib/assemble.js` | 挂载时**异步**抓官方版本抬高下限（失败不影响启动）；自动领取改为 60 秒心跳 + 到点判定 |
| `lib/upstream-api.js` | `fetchClaimedPlans` 扫 `data.plans[]`，按 `unit_type` 求和，`effective_at` 秒→毫秒；`pending` 由 `effective_at > server_time` 判定 |
| `lib/manage-routes.js` | 回填带元数据、恢复活动前缀白名单、`/claimable` 增 `sources:{campaign,records}`、拨开关立即跑一轮 |
| `client.js` | 领取成功后**重新探测**（`catch` 分支也探，兼容幂等 1003）；三态文案区分「探测失败 / 确实没有 / 待生效」 |

测试：**273/273 通过**。

### 排查过程中的错误归因（教训）

`pending[]` 不是上游字段；`1004` 不能归因到「设备配额」（时序混杂）；
`Page.setDocumentContent` 不执行内联脚本；CDP 合成点击的 `isTrusted` 是 `true`；
captcha 宿主方案调的是 `instance.startTracelessVerification()` 而非点击。
详见排查记录第 5 节。

### 同版附带：3012 独立错误码 + 自动清除限流 + 判据收敛

#### 症状（issue #3）

界面报 `上游风控拦截（3012 unusual activity）… 请勿连续重试`，但同一条消息里
写着 **`模型请求重试已取消（3/5）`** —— 文案在劝阻，宿主已经替你重试了 3 次。

同时：账号额度明明已恢复（`/routing` 显示 `usable: true`），**统一选号却选不出账号**。

#### 根因

1. **3012 被抛成 `RATE_LIMIT`**（`plan-client.js` 两处 risk 分支）。
   `errors.js` 的 `isFallbackWorthyCode` 把 `RATE_LIMIT` 列为「值得回退」，
   宿主的 `llm-retry` 也重试它 ⇒ 每次重试都在加重账号冷却（30 分钟 → 24 小时 → 停用）。
   **码与语义相反**：注释三次写「绝不重试」，代码给的是可重试码。
2. **`last_error` 被当成实时判据**。它是历史文本、**没有时间戳**，额度次日恢复后
   那行 1005 还在，`quotaBlock` 于是**永久跳过该账号**。
   实测：四账号 `model_rate_limits` 全空（当日标记已过期）、`/routing` 全部 `usable: true`，
   但选号因 `last_error` 判 limited ⇒ 「额度已开但选不出号」。
3. **钉定与自动选号判据矛盾**：钉定（`plan-client.js:232`）用 `last_error` 秒拒，
   自动选号已不用 ⇒ 同一账号一个拒绝一个放行。
4. **`sink.exhausted` 恒为空**：写入方被删后，`plan-client` 里
   「全部账号额度用尽…已秒级快速失败」整段不可达。
5. **凭据失效被标成 `QUOTA`**：401 引导用户「等次日额度重置」，而钉定路径正确报 `AUTH`。

#### 修复

| 位置 | 改动 |
|---|---|
| `lib/errors.js` | 新增 `RISK_BLOCKED_CODE`（**不进** `isFallbackWorthyCode`）与 `codeForUpstreamKind(kind)`（分类→码的唯一映射点，含编排层补的 `timeout → TIMEOUT`） |
| `lib/fallback.js` | `FRIENDLY` 新增 `RISK_BLOCKED` 中性短句；`RATE_LIMIT` 语义收窄为「只表示 3009 并发限流」 |
| `lib/plan-client.js` | 两处 risk 分支抛 `RISK_BLOCKED`，**抛错前**调 `#clearRateLimitOnRisk()` 自动清该账号×该模型的限流标记；删除钉定的 `hasQuotaError` 判据；删除 `quotaSink`/`quotaBlocked` 死链路；`auth` 不再被误标 `QUOTA`；5 处重复三元链收敛到 `codeForUpstreamKind` |
| `lib/pool.js` | 删除 `hasQuotaError`、`quotaBlock`、`candidates` 的 `sink` 参数与 `exhausted` Set；候选筛选**只看 `model_rate_limits` 硬标记** |
| `lib/manage-routes.js` | `/reset-limits` 返回 `clearedModels` 与 `lastErrorBefore`，清标记后**同时清 `last_error`**；`/routing` 与 `/summary` 新增 `riskBlocked`；`1004` 文案改为「版本门控最常见」 |
| `client.js` | `RISK_BLOCKED` 展示为「已自动清除限流标记，可立即重试」；模型栏 ⚠ 风控徽标；账号卡风控 chip；清除限流结果提示条 |
| `lib/assemble.js` | 删除 4 个纯转发包装；删除描述已不存在实现的孤儿 JSDoc |

测试：**273/273 通过**，且用**变异测试**验证过 8 个变异体全部被检出
（含「恢复 `last_error` 扫描」「改回 `RATE_LIMIT`」「删掉自动清除」）。

#### 硬约束（改回去会怎样）

| 约束 | 原因 |
|---|---|
| `RISK_BLOCKED` **不得**进 `isFallbackWorthyCode` | 3012 有**账号级**冷却惩罚；换通道常是同一批账号，改道等于换个号继续撞 |
| `last_error` **不得**再作为选号判据 | 无时间戳的历史文本，会让账号永久选不出；真耗尽由本次响应写入 `model_rate_limits` 硬标记 |
| 3012 **必须**自动清限流标记 | 用户明确要求：3012 可能是误判，不该让账号被自己的标记锁死 |
| `quotaState` 与 `/routing` 的 `limited` 必须同源 | 两边口径不一致就会出现「徽标说能用、选号说没号」 |

## 1.0.1 — 额度用尽后的「上游黑洞」与终止失败块脱敏（issue #4 / #2）

### #4：1005 之后仍然发请求，黑洞挂满 300s × 2，最后只报「超时或不可用」

实测时间线（单账号池、GLM-5.3-Flash 免费额度跑尽）：

```
23:38:51  请求发出
23:43:53  attempt 1 失败：PROVIDER_ERROR「模型通道超时或不可用」（302s）
23:48:56  attempt 2（宿主 llm-retry 重试）同样失败            （303s）
23:48:56  turn 以 error 结束
```

同一时刻 `zcode_start_plan_status` 里 `lastError` 已是
`额度用尽（1005 exceed quota limit）`。三条独立缺陷叠加：

| # | 缺陷 | 修复 |
|---|---|---|
| 1 | 选号只看 `model_rate_limits[模型]`，`last_error` 已是 1005 也照发 | `pool.hasQuotaError()` / `pool.quotaBlock()`；`candidates()` 把这类账号滤入 `sink.exhausted`，plan-client 据此秒级报 QUOTA |
| 2 | 上游「200 但永不出流」时，读超时写死 180s、且超时被当网络错 | `sse.js` 拆出**首内容超时** `headTimeoutMs`（默认 90s，显著小于宿主 ~300s）与**流内静默** `readTimeoutMs`（180s）；超时收成 `timeoutError` 而不是抛给宿主 |
| 3 | 黑洞落 `PROVIDER_ERROR`，回退名单不认、文案笼统 | 新增 `TIMEOUT` 分类：黑洞 / `AbortError` / `TimeoutError` 一律 TIMEOUT，并在 `isFallbackWorthyCode()` 里进回退名单 |

约束（改动前必须知道）：

- **首内容超时必须小于宿主超时**，否则宿主的 `PROVIDER_ERROR` 先落地，真因被盖掉；
- **黑洞不写当日硬标记**：黑洞的成因未定（额度用尽 / 抖动都长这样），
  写 `model_rate_limits` 等于「抖一次锁一整天」；没有 1005 证据就不该下结论；
- 同一账号最多等 `2 × headTimeoutMs`（默认 180s）就换号/报错；
- 钉定模式仍**绝不换号**，如实报 TIMEOUT。

顺带修掉一颗隐雷：`lastSwitchReason` 的初值是 `'quota'`，导致「一次都没换过轮
就选不到号」（池子空 / 被额度前置检查挡掉）被误标为 quota，文案与错误码一起错。
初值改为 `'none'`，最终码按 `concurrency → RATE_LIMIT / timeout → TIMEOUT / 其余 → QUOTA`。

**计时器不能用 `unref()`**（本仓库第二次踩）：`unref` 之后，在「读操作把事件循环
占满」的场景里定时器永远不会触发 —— 超时保护形同虚设。`sse.js` 的两处都改成
显式 `clearTimeout`。

### #2：回退 / 兜底路径把「另一个通道」的上游原文直送聊天记录

issue 里贴的补丁依赖 `lib/fallback.js`（`sanitizeFailure` / `shouldFallback` /
`scrubFailureChunk`），而本仓库此前根本没有这个模块 —— 于是补丁无处落地。

现在补上，并把它变成**所有失败收尾路径的唯一出口**：

```js
sanitizeFailure(failure)      // → { code, message }：code 保真，message 只说人话
scrubFailureChunk(chunk)      // finish/error 失败块脱敏；其它块原样（同一引用）
terminalFailureChunk(failure) // 直接产出合规终止块
shouldFallback(failure)       // QUOTA / TIMEOUT / RATE_LIMIT 才改道
```

`adapter.stream()` 的三处出口（本通道失败、翻译器失败、正常收尾）全部过
`scrubFailureChunk`。约束：**code 绝不能被脱敏改掉**（宿主的重试 / 回退 / 上报
只认 code），完整原因只进 `#log` 与账号库的 `last_error`。

因此三条旧断言（分别匹配 `/3012/`、`/主号/`、`/已不存在/`）已按新契约更新为
「code 保真 + 文案中性 + 细节进日志」，而不是放宽断言。

### 测试

`tests/quota-blackhole.test.mjs`（11 例）与 `tests/fallback-scrub.test.mjs`（7 例）。
`node scripts/run-tests.mjs`：**262/262 通过**。

## 1.0.0 — 模型列表旁显示「当前使用账号」（实时）

需求：「在模型列表旁边增加当前使用账号，实时的，因为统一选号会自动路由」。

### 外观：照抄 workbuddy 积分徽标（不要药丸）

第一版做成了「描边 + 圆角药丸 + 绿点」，与相邻的模型选择器抢视觉重心。
workbuddy 的徽标其实是一段**注释级**的文字，逐条对齐它的内联样式：

| 属性 | 值 | 说明 |
|---|---|---|
| 外层 wrapper | `inline-flex` + `translateY(2px)` + `marginRight:-8` | 与相邻控件基线对齐 |
| 按钮 | `height:30` `padding:0 6px` `border:0` `borderRadius:8` `background:transparent` | **无外框** |
| 文字 | `fontSize:11` `lineHeight:16px` `color:var(--dsw-alias-label-tertiary)` | 注释级，不抢重心 |

用**内联样式**而不是 CSS 类：composer 插槽与面板是两套上下文，
内联样式不依赖 `<style>` 的注入时机，也不会闪一下默认外观。

| 约束 | 原因 |
|---|---|
| 不能有描边 / 背景 / 药丸圆角 | 会读成一个独立控件，与模型选择器抢重心 |
| 字号 11 + tertiary 色 | 与 workbuddy 同一「注释」语域，才像同一套 UI |
| 状态圆点去掉 | 颜色已由文字表达；多一个点是多余装饰 |
| 换号反馈改成文字变色 | 不加背景块，避免抢注意 |

### 真正的根因：`cannot get property "remote.session" without inject`

CDP 挂上宿主、开 Console 域、重新执行 bundle，抓到唯一一条本插件错误：

```
[dsh-zcode-start-plan] model directory lookup failed:
Error: cannot get property "remote.session" without inject
    at Proxy.directoryFor (…/dsh-client-ui-model-selection/client.js)
```

`ctx.modelDirectories.directoryFor()` **内部**要用 `sessions` / `remote` /
`remote.session`（`ModelDirectoryResolver` 自己的 `static inject`）。宿主 ctx
是**沙箱 façade**，只挂**本 fiber 声明过**的服务，所以这一调用在 Proxy 上就抛。
它发生在 `slots.register({ inject: (sessionId) => … })` 的 props 回调里，
被 `try/catch` 吞掉后返回 `{}` → 组件拿不到 directory → 永远渲染 null。

修复：`ctx.inject(...)` 一起声明内部依赖：

```js
ctx.inject(['modelDirectories', 'remote', 'remote.session'], (scope) => { … })
```

同时 `client.inject` 补 `@deepseek-ai/dsh-api-remotes`（提供 `remote` 服务，
保证加载顺序在调用前）。

| 约束 | 原因 |
|---|---|
| `ctx.inject` 必须声明**被调服务自己依赖的服务** | 沙箱 façade 只挂本 fiber 声明过的；不声明就在调用处抛 |
| `client.inject` 必须含 `dsh-api-remotes` | 否则 `remote` 可能还没就绪 |
| `client.inject` 必须含 `dsh-client-ui-conversation` | 它声明 `conversation.input.right`；`slots.inject` 对未声明槽**静默等待**，永不执行回调 |
| 故障必须打日志 | 这个 bug 因为一开始没有 `console.error` 才拖了两轮；现在失败一定留痕 |

> 之前两轮的判断都是错的：「未声明槽注册会抛错」「inject 回调抛错是主因」。
> 真正的机制是 **沙箱 façade 的 inject 拦截**，与插槽声明无关。

### 之前那一版的记录（已被上面的实测推翻，保留作教训）

### 「徽标不出现」的真正根因：`client.inject` 少了两个包

用 CDP 连上宿主页面，读 `window.__DSH_BOOT__.entries` 对比实测：

```json
// workbuddy（能显示积分）
"inject": ["...dsh-api-remotes", "...dsh-api-session-controller",
           "...dsh-client-ui-renderer", "...dsh-client-ui-conversation",
           "...dsh-client-ui-model-selection", "...dsh-client-locale"]

// 本插件（徽标从不出现）
"inject": ["...dsh-client-ui-renderer"]
```

**`slots.inject(key, cb)` 在槽尚未被声明时是静默等待的**（渲染器源码
`dsh-client-ui-renderer/lib/client.js` 第 1384–1398 行）：

```js
const spec = this._core.specDynamic(key);
if (spec === void 0) return;          // ← 未声明：直接返回，不执行 callback
const disposeEffect = ctx.effect(callback, ...);
```

而 `client.inject` 决定 bundle 的**加载顺序**。本插件没声明
`dsh-client-ui-conversation`，`apply` 就跑在它声明
`conversation.input.right` 之前 → `slots.inject` 那一刻槽还不存在 → 回调永不执行
→ 徽标永不出现，且**日志里一个字都没有**。

DOM 侧同样验证过：`[class*=standardControls]` 里有 2 个子元素，
第一个是 workbuddy 的 `WB.742（积分）`，第二个是模型座 —— 同一格、同一插槽，
它能挂上、我不能，只能是加载顺序。

| 约束 | 原因 |
|---|---|
| `client.inject` 必须含**声明该槽的包** | `slots.inject` 对未声明槽静默等待，不抛错、不重试、不告警 |
| 必须含 `dsh-client-ui-conversation` | 它声明 `conversation.input.right` |
| 必须含 `dsh-client-ui-model-selection` | `modelDirectories` 服务由它提供，`ctx.inject` 靠它 |
| 之前「未声明槽注册会抛错」的判断是**错的** | 那是 `renderSlot` 里的校验（声明方），不是注册方；注册方只是静默等待 |

### 显示规则：不出现「待路由」

需求：「待路由也不应该写出来；如选了号就显示那个号，统一路由就选表中有额度且排第一的，后续路由再更新」。

`/routing` 新增两个字段（都不含凭据）：

- `preview`：`pool.previewOrder(1)[0]` —— 与 `pick` **同一套**「快过期先用」排序的
  第一个，即「下一条请求会用谁」；
- `accounts`：`[{ accountId, nickname }]` —— 钉定栏位靠它把
  `zcode-start-plan-acct-<id>` 换成昵称。

客户端取值优先级（全部是确定值）：

1. 钉定栏位 → 用所选账号 id 查 `accounts` 得昵称（**选了哪个号就显示哪个号**）；
2. 有真实派发记录且属于该栏位 → 用记录（带「上次：model」）；
3. 统一栏位有记录 → 真实路由到的账号；
4. 统一栏位无记录 → `preview`（表里排第一的账号）；
5. 空账号池 → 「无可用账号」。

### 实现（照 workbuddy 积分徽标的方案）

- Client 贡献物 `ModelRouteBadge` 挂在 **`conversation.input.right`** ——
  composer `standardControls` 行里就渲染在模型座**正前方**的那一格；
- **只在选中本插件模型时显示**：读宿主 model directory
  （`useSyncExternalStore(directory.store.subscribe, getSnapshot)`），
  按 `selection.provider` 前缀判归属，非本插件一律 `return null`；
- Host 侧 `AccountPool.noteRouted()` 在**每次真实派发前**回填
  `{ accountId, nickname, modelId, at }`（进程内），`GET /api/zcode-start-plan/routing` 暴露；
- 徽标可点（立即刷新），换号时闪一下；显示「当前账号 / 钉定 + 昵称」。

### 事故记录：第一次实现把面板改白

第一次用的座位是模型座的 `.label` 子座位，在宿主里**从未被声明**：
`dsh-client-ui-model-selection` 只 `renderSlot()` 调用它，没有任何包的
`slots.register({ name })` 注册表声明过它。向未声明的槽注册会抛错，
错误顺着同步 `apply` 冒泡进 DSH loader，**整个 client bundle 的 apply 被打断**，
配置页随之消失（不只是徽标不出现）。

| 约束 | 原因 |
|---|---|
| 座位只能用 composer 注册表里**已声明**的槽 | 未声明 → 注册抛错 → 整个 bundle 的 apply 死掉，配置页一起白 |
| `modelDirectories` **不能**进硬 `inject` | 硬 inject 缺一个服务就整个 fiber 挂起；用 `ctx.inject([...])` 延迟注入，缺了只是徽标不出现 |
| 每个贡献都包 `guardContribution` | 任何一次注册失败降级成 `console.error`，不再冒泡打断 loader |
| 数据源是 `pool.lastRouted()`，不是配置里的钉定账号 | 统一选号每请求都会换号（快过期先用/忙标记/限流切换），配置值会立刻说谎 |
| 拿不到真值就**隐藏**，不放占位 | 留一个可能过期的名字冒充「当前账号」比不显示更糟（workbuddy #99 同款收敛） |
| 只在选中本插件模型时轮询 | 别的模型下一次请求不会换号，读了也是噪声 |
| `/routing` 只回 accountId/昵称/模型 id/时间戳 | 前端永不接触凭据（有测试断言不含 jwt/device_mid） |

回归闸（`tests/client-panel.test.mjs`）：断言注入的每个座位都在 composer
已声明集合内、禁止那个事故座位、`modelDirectories` 不进硬 inject、注册被 guard 包住。

## 0.9.9 — 统一选号的 any-error 韧性：同账号两连败自动换号

报障：「当使用统一选号时，出现任意的错误两次自动更换另一个账号。现在有一个
bug：压缩插件调用时额度正好用完，所以阻断了对话。」

### 根因（对宿主 dsh-compaction-basic 真源码核实）

- 压缩摘要是**一次性 `ctx.llm.stream()` 直调**，不走 agent-loop 的
  `agent/request-error` 重试瀑布；失败在 `agent/pre-step` 里只 warn 一句
  「step compaction failed; continuing the turn」就继续主请求；
- 本插件 plan-client 此前只有 quota / concurrency / captcha 会换号，
  `other`（500、网络抖动）与 `auth`（401/1002）**当场 throw**；
- 叠加后果：同一坏账号被压缩调用撞一次（错误①）+ 主请求撞一次（错误②），
  两次都不换号 ⇒ 整轮失败，对话被阻断。

### 修复

- **每账号失败计数**（`accountFailCounts`）：统一选号下同账号连续
  `PER_ACCOUNT_FAIL_MAX = 2` 次失败（无论错误类：other / auth / 网络）就换
  下一个账号；非 200、HTTP-200 业务错误、网络异常三条路径同口径；
- **3012 风控保持绝不重试**（账号冷却惩罚优先于韧性），当场 throw 不计数；
- **钉定模式不受影响**：钉定只有一个账号，失败如实报错（换号会让钉定名存实亡）；
- **换轮文案保真**：`other`/auth 换轮保留真实上游错误（修复了换轮覆盖成
  「已用尽」把凭据失效 1002 抹掉的复发）——终态错误码按非并发归 QUOTA，
  但 message 带真实原因；只有 quota 换轮才用标准「已用尽」文案。

### 硬约束

| 约束 | 原因 |
|---|---|
| 统一选号下同账号两连败必换号 | 压缩直调 + 主请求各撞一次 = 对话阻断（本次报障）；两次都在同一账号失败就不再给它机会 |
| 3012 风控绝不重试、绝不换号 | 连续触发有账号冷却惩罚（30 分钟 → 24 小时 → 停用），韧性与它冲突时它优先 |
| 换轮失败文案必须带真实上游原因 | 覆盖成「已用尽」会把 401 凭据失效 / 上游 500 带去「等额度重置」的错误排查方向（两次踩坑） |
| 钉定模式不参与换号韧性 | 钉定的语义就是「失败意味着这个账号不行」；换号 = 名存实亡 |

### 面板「总额度」把未生效额度也计入分母

需求：「把未启用的额度也加入进总额度」。

#### 修复

- `TotalQuota` 现在把各账号 `balance.pending[]`（已领、未到生效点）的
  `grantUnits` 汇总进**分母**，标题行追加「其中待生效 X」；
- 未生效部分按**生效日**单独分层渲染（条纹条 + 「HH:mm 起可用」+ 作废时间），
  不提前并进现有到期分层；
- 只有未生效额度、余额桶全空时也会渲染总额度行（此前整行消失）。

#### 硬约束

| 约束 | 原因 |
|---|---|
| 分子只算已生效剩余 | 「现在能花多少」与「池子共有多少」是两个数；把待生效算进分子会让进度条虚高 |
| 待生效必须单独分层 | 并进今天到期那层会显示「3亿 / 3亿」满格，读起来像马上可花 |
| 分层键用生效日而非到期日 | pending 的 `expiresAt` 是整份 plan 的作废时间，与生效日无关 |

### 调试端口提示文案改成「能照着敲」

报障：「怎么用调试模式启动 dsh？插件里的那句提示错误。」

#### 现象

面板 tooltip / `zcode_start_plan_status` / 领取失败三处都在说
「请以 --remote-debugging-port 启动 DSH」，但只给了**参数名**，没给**可执行的一行**，
也漏掉了两个必然踩的坑：

- 宿主有**单实例锁**：旧实例还活着时再启动只触发 second-instance 聚焦旧窗口，
  自己 `quit()`，`--remote-debugging-port` **完全不生效**（必须先真的退出）；
- PowerShell 里带引号路径直接跟参数会被当成输出语句，报
  「表达式或语句中包含意外的标记 remote-debugging-port」—— 必须加 `&` 调用运算符。

#### 修复

- `minter.probe()` 的原因串重写：给出**绝对路径**的可复制命令（含 `&`）、先退出旧实例的
  前提、端口被占时改哪个环境变量、不想用 CDP 时的 `mode: "manual"` 出口；
  底层异常原文（`fetch failed`）不再抛给用户；
- 新增 `launchCommand()`（`lib/captcha/minter.js`）：与 `assemble.buildRestartCommand`
  同一份宿主安装位置候选；**探不到就返回占位符**，绝不猜路径；
- `plan-client` 的 `CAPTCHA_FAILED` 错误串改用它，不再硬编码占位路径；
- 面板 tooltip 改说「开调试端口重启」= 取可复制的启动命令（不再暗示是另一套模式）。

#### 面板布局：命令要贴着它对应的那句提示

旧实现把命令块挂在整组**最底部**（自动领取拨盘下方），而「连不上调试端口」这行字在
顶部 —— 用户要复制的东西在几百像素之外；`__restart` 还是**单一槽位**，普通重启指引和
带端口指引会互相顶替，用户看到的那条命令与当前语境对不上。

- 抽出 `restartGuide(slot)` 统一渲染命令块；
- 载体不可用时，新增一行「连不上宿主调试端口 127.0.0.1:9229：先彻底退出 DSH 再带端口重开」，
  带端口命令**紧跟在这行下面**（同一段上下文，点按钮即出现）；
- 指引按 mode 分槽：`__restartDebug` / `__restartPlain`，互不覆盖；
- 「领取 / 收起」按钮留在标题行（放在提示行里会被挤走）。

#### 硬约束

| 约束 | 原因 |
|---|---|
| 命令里的 exe 路径必须是**绝对路径** | 插件进程 cwd 是工作区目录，相对路径必然指错 |
| PowerShell 示例必须带 `&` | 漏了必报「意外的标记」，这是用户实际踩到的第一个错 |
| 提示必须自带「先退出旧实例」 | 单实例锁会让带端口重启**静默无效**，用户会以为参数写错了 |
| 探不到安装位置给占位符 | 猜一个路径让用户去跑，比让他补全危险得多 |
| 文案必须说明日常对话不受影响 | 调试端口只在领 captcha 时是硬性需求，否则开不了端口就不敢用插件 |

## 0.9.8 — API Keys 管理区重构（现代控制台形态）

需求：「API 管理换成更现代的管理方式，目前太简陋了」。

### 旧形态的问题

一条扁平行塞 7 个控件（名字/用量/−/限额/+/状态/钉定/删除）；限额只能 ±100 万
步进（调到 4.2 亿要点 420 次）；新 key 明文只有一行 code（无复制按钮）；
删除一键即中、无确认；创建表单三个空输入框常驻面板；空列表零引导。

### 新形态（参照 OpenAI / Anthropic / Linear 控制台的通行模式）

- **卡片化列表**：每把 key 一张卡 —— 头行（状态点 + 名字 + 启用/钉定 chip +
  创建日期）、用量行、操作行，信息分层不再挤压；
- **用量进度条**：已用/限额可视化，**≥90% 转危险色**（快用完一眼可见）；
- **限额编辑**：点「限额：500万」展开预设分段（100万/500万/2000万/不限）+
  自定义输入 + 保存/取消，取代无级步进；
- **新 key 强调卡**：成功色描边 + 等宽明文 + 「复制」（clipboard API）+
  「我已保存」关闭 —— 明文只此一面且不常驻；
- **两步删除确认**：第一次点只武装（出现实底「确认删除？」），3 秒不确认
  自动回退；防误触；
- **创建表单折叠**：收进「+ 新建 API Key」按钮；空列表给「生成第一把」引导。

### 硬约束

| 约束 | 原因 |
|---|---|
| 删除必须两步确认 | 一键即中的破坏性操作是误触重灾区；确认态 3 秒自动回退防「忘了关」 |
| token 明文只在创建响应出现一次（服务端既有契约，不变） | 列表下发明文/掩码 = 泄露或定位失败（0.9.5/0.9.6 两轮教训） |
| CRUD body 键名 `id`、失败冒泡错误行（0.9.7 契约，不变） | 服务端按 `body.id` 定位；静默 catch 让按钮「没反应」无从排查 |
| 样式只用宿主主题 token（`--dsw-alias-*`） | 浅色/深色主题都要成立；不 import 任何宿主 Client 包 |
| 测试的状态化 React 桩必须**重建模块** | 组件闭包绑死构建时的 React —— 复用 FakeReact 版组件时 setState 永远 no-op，两步交互测不出来 |

## 0.9.7 — 双轴审计修复：领取纪律闭环、流式门禁、契约文档对齐

来源：根提交 → 0.9.6 的全量双轴审计（Standards 轴 smell 基线 + Spec 轴官方契约）。
追加：真实报障「已有的 api 无法删除」——0.9.6 删除修复的漏网之鱼（见硬约束表）。

### Spec 轴（实现与契约相悖，全数修复）

- **confirm 回执双向违背（最重）**：`auto-claim` 对任意领取结果（含 1004/1005
  失败）都发 `marketing/touch/action confirm`，而手动 `/claim` 成功后**从不**发。
  纪律（docs/upstream-protocol.md）：**只在 `0`/`1003` 后发** —— 失败时发 =
  叫服务端别再投了（白丢机会）；成功不发 = 服务端重复投放（每轮白烧 captcha）。
  现两侧同口径：auto-claim 按 `ok/code` 门禁；`/claim` 接受可选 `campaignId`
  （面板从 `/claimable` 探测结果带上），成功后发 confirm；
- **auto-claim 不补活跃上报**：tick 直接查投放，缺 `app_launch` +
  `app_daily_active` ⇒ `preview` 恒空 ⇒ 每日赠送包永远探测不到，自动领取
  静默失效（面板/CLI 路径此前已补，唯此路径漏）。tick 现在每账号查投放前
  先 `reportActivation`；
- **OpenAI 流式缺 finish 门禁**：非流式有 `ended before finish` 检查，流式
  `toOpenAiSse` 却在循环结束后无条件发 usage/[DONE] —— 上游半截断开时客户端
  把半截输出当完整结果持久化。现在流式收尾未见 `finish` 时发 error 帧、
  不发 usage/[DONE]（与非流式同口径）；
- **契约文档与实现脱节**：`docs/local-endpoints.md` 改为分发 key 鉴权口径
  （0.9.5 起主 apiKey 已废除，旧文档仍承诺 `openai-api-key` 文件与
  `DSH_OPENAI_GATEWAY_API_KEY`）；`docs/host-contract.md` 的
  `inject = ['llm','tools','timer','webServer']` 更正为三硬依赖 +
  `webServer` 可选注入（与 index.js 一致）；README 补分发 key 能力声明。

### Standards 轴（smell 基线，判断题择要处理）

- **Duplicated Code**：`plan-client` 的 3009 处理（忙标记→退避→钉定报错→换号）
  在非 200 与 HTTP-200 两处近乎逐字重复（~25 行×2）→ 提取 `#handleConcurrency`；
  `anthropic-body` 的 attachment 引用提取两处各写一份 → 共用 `attachmentIdOf`
  （防两处字段名集合漂移）；两适配器的 `imageRequestPricing` 空实现 → 共用
  模块级 `imageRequestPricingDefault`（宿主直调契约的注释只留一份）；
- **Speculative Generality**：删除无调用方的 `/use` 路由（0.7.0 起 expiry
  选号、面板无「使用」按钮；改顺序统一走 `/reorder`）；删除 `estimatedReadyMs`
  兼容字段（同包发布的 client.js 从不读它）；清理已废弃的 `requestRestart?`
  JSDoc；修正 `ZCODE_BILLING_PREVIEW_URL` 的过期注释（0.8.0 双来源合并后
  `fetchPreviewPlans` 在用，非纯兼容遗留）；
- **Middle Man**：`buildRestartCommand` 直传引用（去转发 lambda）；
- **Data Clumps / 配置漂移**：`Config` schema 的默认值投影改为**直接引用
  `DEFAULT_CONFIG`**（此前两处手写字面量，改一处漏一处即漂移）；
- **不拆项（审计结论的修正）**：用量三元组 `{inputTokens, outputTokens,
  requests}` 已由 `distribution-keys.js` 单一模块拥有（建/投影/校验/记账同域），
  引入新类型属为拆而拆，保留；`client.js` 面板单文件暂保留（拆模块收益不抵
  装载结构风险，待下次面板功能改动时顺势处理）。

### 硬约束

| 约束 | 原因 |
|---|---|
| confirm 只在 `0`/`1003` 后发 | 两个方向都踩过：乱发白丢投放、不发白烧 captcha |
| 查 preview 前必补活跃上报 | 不补则 preview 恒空（官方启动行为实证） |
| 流缺 finish 绝不发 usage/[DONE] | 谎报成功会让半截输出被持久化 |
| `/claim` 不带 campaignId 仍可领取 | 老面板兼容；confirm 缺 campaignId 时静默跳过（`reportMarketingAction` 对空 campaignId 是 no-op） |
| 分发 key CRUD 请求体键名必须是 `id` | 0.9.6 只改了服务端与调用点，`op()` 序列化仍是 `{token: …}` ⇒ body 里没有 `id` 键 ⇒ 服务端 400「需要 id」，**删除/禁用/限额调节全部失效**且 catch 后静默（真实报障「已有的 api 无法删除」） |
| 面板 CRUD 失败必须冒泡成错误行 | 静默 catch 让「按钮没反应」无从排查 —— 本次事故的第二半 |
| **加载时迁移**：0.9.6 前落盘的 key（无 `id`）必须补稳定 id 并立即落盘固化 | 旧 key 是 0.9.6 之前建的，文件里只有 token —— 投影出 `id: undefined`，JSON 丢键，面板永远删不掉（真实报障「已创建的 id 丢失无法删除」）。不在加载时固化的话，重启会给同一把 key 换新 id，「稳定 id」名存实亡 |

## 0.9.6 — 分发 key 按 id 定位（删除/调节修复）+ 不限额的设限额入口

### 症状

「删除按钮没用，而且不限额的 API 不应该有增加的选项」。

### 根因（删除）

列表下发的 token 是**掩码**（`••••mLuw`），前端 `op(key.token, 'delete')` 拿掩码
去删 → 后端按**明文** token 匹配 → 找不到 → 404。也就是说除刚创建的那把外，
任何 key 刷新列表后就永远删不掉了。

### 修复

- 每条分发 key 增加稳定公开 `id`（`dk_` 前缀，非敏感）：列表用它、
  update/delete 按 **id** 定位；token 从列表**完全消失**（只创建响应有一次明文）；
- 不限额的 key：`+` 变为「设限额」（一键设 500 万起点），`−` 仍禁用 ——
  「不限」行不再出现无意义的递增按钮。

### 硬约束

| 约束 | 原因 |
|---|---|
| 列表永不携带 token（明文或掩码） | 掩码当 id 用 = 定位失败（本条 bug）；明文 = 泄露 |
| CRUD 定位只用稳定 id | id 非敏感且稳定，token 只服务鉴权 |
## 0.9.5 — 废除主 apiKey；分发 key 限额调节

### 需求（用户）

「主 key 不需要了」——彻底删除。网关**只认分发 key**。

### 变更

- **主 apiKey 全链路移除**：`resolveOpenAiApiKey`、`openai-api-key` 文件、
  `DSH_OPENAI_GATEWAY_API_KEY` 环境变量、`/openai-gateway?reveal=1` 全部删除；
  网关启动不再生成/读取任何主 key。没有分发 key 时网关拒绝所有请求（401）；
- **面板精简**：网关区只剩状态行 + 开关（去 apiKey 显隐与「已开启（重启后生效）」
  文案）；分发 key 区的说明压缩成一句；
- **限额 −/+ 调节**：每条分发 key 行带 `−` / `+` 按钮（步进 100 万 tokens），
  点完即写（update op），不用弹输入框；「不限」的 key `−` 禁用（先设限额）。

### 硬约束

| 约束 | 原因 |
|---|---|
| 网关只认分发 key | 单一鉴权路径；主 key 是绕过限额的后门 |
| 用量记账在生成器内部旁路观察 | 并发消费同一生成器会互相抢帧（实测：记账协程吃掉 head 的 reasoning 帧） |
## 0.9.4 — 分发 key：多 key、限额、钉定账号、用量计量

### 需求（用户）

「新增分发 key：可以生成多个 key、设置限额、账号、额度用尽是否切换」。
用户决策：**额度用尽即拒绝（不切换）**；账号**可选绑定**（不绑 = 用整个池）。

### 模型

主 apiKey 之外可生成任意多个分发 key（`zsp-` 前缀 + 22 位 base64url）：

| 字段 | 语义 |
|---|---|
| `name` | 给谁的（人类标识） |
| `quotaTotal` | token 限额；null = 不限 |
| `accountId` | 可选钉定：只烧该账号（plan-client 的 pinned 语义，绝不换号）；不绑 = 池内 expiry 选号 |
| `enabled` | 禁用立即 401（用量保留） |
| `usage` | 累计 input/output tokens 与请求数 |

**额度用尽即 429**（`quota_exceeded`）——给外人用时隔离最强，不怕烧超（用户决策）。

### 实现

- `lib/distribution-keys.js`：key 表持久化（`distribution-keys.json`，变更即写）、
  限额判定、脱敏展示（token 尾 4 位）；
- openai-gateway 两级鉴权：主 key 或分发 key；分发 key 命中后按限额/禁用判定，
  请求从 chunk 流收 `usage` 记账（**只有产出才计**——被拒/上游失败不消耗），
  回写节流 1s 落盘（每次请求写 JSON 会把它变成热点）；
- `POST /distribution-keys?op=create|update|delete` + `GET`（脱敏列表）：
  **token 明文只在创建响应出现一次**（服务端保存的是可复现形态，但展示纪律
  与主 key 一致：丢了删了重建）；`accountId` 创建时校验在池内；
- 面板「分发 Key」区：生成（备注/限额/钉定账号下拉）、逐条用量与剩余、
  禁用/启用/删除。

### 硬约束

| 约束 | 原因 |
|---|---|
| 额度用尽不切换主额度 | 用户决策：给外人用时隔离最强 |
| 分发 key 钉定账号绝不换号 | 「钉定」语义（0.3.0 起）：换号让它名存实亡 |
| token 明文只出现一次 | 与主 key 同一展示纪律；列表永久是脱敏形态 |
| 用量记账只计有产出的请求 | 被拒/上游失败没有消耗，计了就是虚扣 |
| accountId 创建时校验在池内 | 钉到不存在的账号 = 该 key 的请求全 404 |
## 0.9.3 — 面板：池子总额度置顶 + OpenAI 端点配置区

### 需求（用户）

「写一个总额度在顶上，以及转发 OpenAI API 功能自定义面板未加入」。

### 变更

**① 总额度行（面板置顶）**

- `TotalQuota` 组件：把各账号**已加载**的余额桶求和，按到期日分层显示
  （同一天到期的合并成一条进度条，快到期的排前）；
- 标注 `N/M 个账号已加载`——余额是懒加载的，没加载完的账号不计入（诚实显示）；
- `formatTokens`：token 数紧凑显示（3.9亿 / 500万 / 8400）。

**② OpenAI 兼容端点配置区**

- 面板新区块：状态点 + 「OpenAI 兼容端点」+ 运行状态（`baseUrl` 或「重启后生效」）
  + 拨盘开关 + apiKey 显隐（常态掩码 `••••后4位`，点击向宿主要全量）；
- `GET/POST /openai-gateway`：状态读运行时句柄；开关写 `settings.json` 的
  `openaiGatewayEnabled`（config 显式 true 时始终开）——**重启宿主生效**，
  UI 写明；apiKey **绝不进 summary**（只在显式 reveal 的那次请求下发）；
- summary 新增 `openAiGateway` 状态块（running / enabledInSettings / baseUrl / port）。

### 硬约束

| 约束 | 原因 |
|---|---|
| apiKey 不进 summary、常态掩码 | summary 是面板首屏必拉的；apiKey 泄进每次请求 = 泄进日志与截图 |
| 开关不热切换 | HTTP server 热启停牵扯端口占用；「重启生效」写在 UI 上 |
| 未加载账号不计入总额 | 拿「加载中」当 0 汇总是撒谎 |
## 0.9.2 — 领取面板「一视同仁」：已领账号也显示活动

### 症状

用户：Venshell 刚领取后才显示活动，别的号不显示，理论上一视同仁。

### 根因（2026-10-31 实测）

服务端行为：**领取成功后 `marketing/touch` 不再给该账号投放**（`deliveries` 变空）。

| 账号 | 投放 | 领取记录（`billing/balance` 的 `plans[]`） |
|---|---|---|
| 森也 / Venshell / baqkh937 | 0（已领过） | 有 `zcode-v3-start-plan-1030-wk (active)` |
| Ye Send | 1（投放中） | 无 |

⇒ 只看投放：已领账号显示「无可领」，未领的显示「可领」——参差不齐，
而领取记录在 `balance.plans[]` 里明明可查。

### 修复

- `fetchClaimedPlanIds`：读 `billing/balance` 的 `plans[]`（失败返回空集合不抛）；
- `/claimable` 合并两个来源：投放中的标可领；无投放但记录里有的（限
  `zcode-v3-start-plan-` 前缀）标 `claimed: true`；
- 面板：每账号显示全部已知活动，已领的显示「已领取」且按钮禁用
  （按钮只对真正可领的条目生效）。

### 硬约束

| 约束 | 原因 |
|---|---|
| 已领活动必须可见（标「已领取」） | 「一视同仁」：参差不齐的列表让用户以为其它账号坏了 |
| 领取记录前缀过滤 | `balance.plans[]` 含非活动 plan（如 0817 常驻包），全部回填会把面板变成账单页 |
## 0.9.0 — 本地 OpenAI 兼容端点（`/v1/chat/completions`）

### 需求

「支持 openai 格式吗？」——此前**不支持**：本地只有 Anthropic 格式的 `/v1/messages`。
现在新增 `lib/openai-gateway.js`，与它**并列**（可同时开启），共用同一个
`planClient.call()`（账号池、换号、captcha、限流全部复用）。

### 用法

```yaml
# cordis.patch.yml
openaiGateway:
  enabled: true
  port: 17900
```

```bash
curl http://127.0.0.1:17900/v1/chat/completions \
  -H "Authorization: Bearer <~/.dsh/zcode-start-plan/openai-api-key 的内容>" \
  -H "Content-Type: application/json" \
  -d '{"model":"GLM-5.3-Flash","stream":true,"messages":[{"role":"user","content":"hi"}]}'
```

任何 OpenAI 兼容客户端（Codex / Cline / Continue）填 `baseURL = http://127.0.0.1:17900/v1` +
该 key 即可。端点：`GET /v1/models`、`POST /v1/chat/completions`、`GET /health`（免 key）。

### 对齐参考实现（deepseek-harness-codearts 的 `openai-gateway/`）

| 坑 | 症状 | 对策 |
|---|---|---|
| `typeof x === 'string'` vs `!== undefined` | 真实 SSE 里 `content` 与 `reasoning_content` **另一侧恒为 null** ⇒ 首帧 `Cannot read properties of null` | 一律 `typeof` 判断 |
| 孤儿 `tool` 结果 | 上游 400，而坏历史每轮原样重放 ⇒ **会话永久报废** | 发请求前剔除配对已坏的结果 |
| 同 id 既有好又有坏调用 | 只看 dropped 会删掉好调用的回执 ⇒ 留下孤儿 tool-call | 剔除条件 `dropped && !kept` |
| 分片带空 `function.name` | 清空已解析工具名 ⇒ `unknown tool ""` | 只接受非空覆盖 |
| 空 assistant（调用被剔光） | 变 wire 上的空开头发言 ⇒ 上游 `model_param_invalid` | 整条剔除；**正文非空的保留** |
| 上游 `{status:200}` 表业务失败 | 「额度用尽」被客户端读成**成功** | 状态码门禁 400–599 |
| 流缺 `finish` | 半截输出被当完整结果持久化 | 报错而非假装成功 |

**实现期自己踩到并修掉的 bug**：`result.decoder` 是
`{ read(): Promise<{done, value?}> }`（plan-client.js 的返回类型注释），**不是**异步
生成器。误当生成器 `for await` 消费 → `read is not a function` → 被 catch 兜住后只发
一帧 error chunk，表现为「流式只有一个 reasoning 帧就断了」。已加回归测试用**真实
decoder 形状**驱动整条 HTTP 路径。

### apiKey 策略

- 默认持久化在 `dataDir/openai-api-key`，形态固定 `randomBytes(32).toString('base64url')`
  （定长 43 位 `[A-Za-z0-9_-]`）；
- 支持 `DSH_OPENAI_GATEWAY_API_KEY` 环境变量（优先）；
- ⚠ **文件内容异常时报错而不是静默换 key** —— 静默换会让所有已配置客户端同时 401，
  而用户只看到 "unauthorized"，无从判断是自己粘错了哪一位还是服务端变了。

### 硬约束

| 约束 | 原因 |
|---|---|
| 日志与错误里永不打印 apiKey | 它会被贴进配置文件和 bug 报告 |
| `/health` 不校验 key | 探活工具不该持有凭据 |
| `tool_choice` 只支持 auto / none | 其余取值 DSH 侧表达不出来，静默降级会让客户端误以为约束生效 |
| 工具名判据只有一份（trim 后非空） | 预扫与主转换各写一遍会静默漂移 |
| 工具 id 判据**不 trim** | id 是不透明标识符，trim 会让配对找错对象 |
## 0.8.0 — 领取链路对齐参考实现（版本门控 + 双来源 + 转发头逐字对齐）

### 来源（用户指路）

参考 [deepseek-harness-codearts](https://gitee.com/iJetLi/deepseek-harness-codearts)
的 zcode 领取实现（`zcode-upstream.ts` / `zcode-auth.ts`，全部为真机实测结论）。

### 变更

**① 版本门控（最关键 —— 之前「有活动也领不到」）**

`marketing/touch` 与 `billing/claim` 两端点的 `X-ZCode-App-Version` 必须抬到
≥ **3.16.3**（`zcodeVersionGatedAppVersion`：凭据版本与门控值取较大者）：

| 版本 | 实测（参考实现，真机） |
|---|---|
| `3.14.3` | 投放恒空；claim `400 / 1004 no permission`（文案「当前账号或**客户端版本**不满足领取条件」，极易误判成账号没资格） |
| `3.16.2` | claim `200 / code 0` |

推理路径**不抬**（`3012` 消融矩阵在 3.14.3 取的，无证据不扩大）。脏 `app_version`
（含换行注入）被 semver 白名单挡住 —— 它原样进 `User-Agent`/`Headers()`。

**② 双来源合并**

`fetchClaimablePlans` = preview（每日赠送包）+ marketing（1024 这类活动**只在投放里**）
按 planId 合并：preview 优先、只补 marketing 的 `campaignId`（领完要回执）；都按
priority 降序。

**③ 营销投送解析加固**

- plan 元数据在投送物**镜像多处**（banner.background.args、success_popup.hero.args），
  递归扫描（深度上限 8）取代写死按钮路径；
- `grant_units` **求和**（1024 活动两条 entitlement：3 亿 Flash + 2 亿 5.3，
  只取第一条会少报 2 亿）；不同 unit_type 不混加；
- popup / banner.success_popup 的按钮也扫（投放 schema 有三种位置）。

**④ confirm 回执门控**

`reportMarketingAction('confirm')` 只在领取成功（`0`/`1003`）后发 —— 不回报服务端
会**重复投放同一 campaign**，每轮白烧 captcha；失败时绝不发（等于叫服务端别再投了）。

**⑤ API 转发头逐字对齐官方抓包（18 头）**

| 修正 | 旧 → 新 |
|---|---|
| `X-Release-Channel` | `stable` → `production` |
| `X-Platform` | `win32` → `win32-x64` |
| 新增 | `X-Title` / `X-Os-Version`（os.release 真值）/ `X-ZCode-Agent` / `X-Session-Id`（每账号稳定）/ `X-ZCode-Session-Type` / `X-Request-Id`（每请求）/ `X-ZCode-Trace-Id`（每请求） |

`claimPlan` 的业务码解析认**字符串数字**（`{"code":"3012"}` 此前被 `num()` 吃成
undefined，风控码整条丢失）。

### 硬约束

| 约束 | 原因 |
|---|---|
| marketing/claim 必须抬版本 ≥3.16.3，推理必须不抬 | 两侧各有实测依据，混用两头都坏 |
| 凭据里的 `app_version` 永不被改写 | 门控只影响请求头 |
| 会话 id 每账号一个（不能全局常量） | 全局 id 会把多账号轮换关联成「同一会话」 |
| confirm 只在 0/1003 后发 | 失败时回报 = 白丢投放 |
| 投送物递归扫描有深度上限 | 服务端可控的任意 JSON，递归必须有界 |
## 0.7.1 — 移除账号卡片高亮（聚焦框）

expiry 选号（0.7.0）下「下一个用的账号」是动态计算且随每次余额刷新变化，
高亮框反而误导（看起来像手动置顶的残留）。按用户决策移除：

- 卡片 `data-next` 边框高亮、`isNext` prop、`nextAccount` 计算、对应 CSS 一并删除；
- 卡片视觉恢复中性，账号顺序即面板顺序。
## 0.7.0 — 统一选号默认「快过期先用」；移除「使用」按钮

### 变更（用户决策）

「使用」按钮的置顶（手动顺序）被证实对钉定会话无效（0.6.9 排查），且手动排序
本身容易让快过期的额度白白作废。用户决策：**统一选号默认按到期时间取号**，
并移除失去意义的按钮。

### 行为

- **`config.selectionOrder`（新增）**：
  - `'expiry'`（默认）：**快过期的先用** —— `pool.pick` 按 `/balance` 回填的
    最早有余额桶到期时间升序取号（`pool.noteExpiry` 进程内缓存，不落库）；
    无到期数据的账号排最后但仍参与；全部无数据时按手动顺序兜底；
  - `'manual'`：0.6.x 旧行为（面板置顶优先），仍可配置切回。
- **面板移除「使用」按钮**：expiry 模式下置顶不决定顺序，按钮没有意义。
  卡片高亮（`data-next`）保留 —— 它现在显示的是「下一次快到期的账号」。
- 钉定栏位（`-acct-xxx`）不受影响：固定消耗指定账号是设计契约。

### 硬约束

| 约束 | 原因 |
|---|---|
| 到期缓存只存进程内存 | 余额是上游现拉数据，落库 = 过期快照误导选号 |
| 无到期数据的账号排最后但不跳过 | 缺数据 ≠ 不可用；跳过会白白浪费有额度的账号 |
| 两种策略互斥，非法值回落 expiry | 「快过期先用」是默认契约，静默回落安全 |
## 0.6.9 — 「使用」按钮补作用域说明（排查「点了没作用」）

### 排查结论（功能本身是好的）

用户反馈「聚焦框默认在第一个账号、使用按钮没实际作用」。全链路实测：

| 环节 | 实测结果 |
|---|---|
| `POST /use` | 真实调用成功，SQLite `added_at` 顺序立即变化 |
| summary 顺序 | 立即跟随（面板卡片顺序 = 新顺序） |
| 前端高亮 | 首位 `data-next=true` + 「使用中」，其余显示「使用」（假 React 渲染验证） |
| `pool.pick` | 按 `added_at` 升序取第一个启用账号 —— 与置顶一致 |

**真正的原因**：会话用的是模型选择器里的**钉定栏位**（`zcode-start-plan-acct-xxx` /
`@acct:` 后缀）。钉定模式固定消耗指定账号的额度、绝不换号 —— 这是 0.3.0 起的
设计契约（用户选了「GLM · 主号」就该吃主号）。置顶只影响**统一选号**栏位。

### 修复（0.6.9）

- 「使用」按钮加 `title` 提示：「下次统一选号优先用这个账号（钉定栏位不受影响）」；
- 源码注释写明作用域；新增契约测试锁住该提示。

### 硬约束

| 约束 | 原因 |
|---|---|
| 钉定栏位永不因置顶换号 | 「钉定」的语义就是固定消耗；换号会让它名存实亡 |
| 「使用」按钮必须说明作用域 | 否则用户在钉定会话里验证置顶 → 必然得出「没作用」 |
## 0.6.8 — 额度桶分开显示各自的到期时间

### 症状

账号有多个额度桶（不同活动领取的包到期时间不同）时，面板只画一条汇总进度条，
到期时间只显示**最早的**那个 —— 其余桶的到期信息被吞掉。

### 修复（0.6.8）

- `fetchBalance`：`buckets` 按「有余额优先 + 到期时间升序」排序（空桶沉底），
  每桶自带 `remainingUnits/totalUnits/expiresAt`；
- `/balance` 逐桶下发 `{planId, showName, remaining, total, expiresAt}`；
- 面板：**多桶 = 每桶一条进度条**（桶名 + 自己的剩余/总量 + 自己的到期时间）；
  单桶保持旧汇总条，视图不膨胀。

### 硬约束

| 约束 | 原因 |
|---|---|
| 汇总条只该在单桶时使用 | 多桶共用一条 = 除最早外全部到期信息丢失 |
| 空桶沉底但不删 | 用户要知道「哪些包用光了」 |
## 0.6.7 — 面板「账号列表消失」：summary 不再被余额拉取阻塞

### 症状

打开插件面板长时间停在「加载中…」，账号列表迟迟不出现（看起来像消失了）；
但对话照常可用 —— 数据都在，只是被阻塞的请求挡住。

### 根因

`/summary` 在返回前用 `Promise.all` **并行拉全部账号的余额**：fetchBalance
每账号超时 30s，上游慢/不可用时（两个账号同时 30s 超时）summary 要 60s+ 才吐。
账号数据本身在 SQLite 里毫秒可读，却和慢速网络请求绑在同一个响应里。

### 修复（0.6.7）

- **summary 只读库、立即返回**：`balance: null` 语义从「拉取失败」改为
  「未拉取」；整个响应毫秒级。
- **客户端懒加载**：对 `balance: null` 的账号**逐个** GET `/balance?id=` 补拉
  （此前 api() 助手是 POST body，而该路由读 query —— 顺手修正为直接 fetch GET）。
  单账号慢/失败只影响自己那张卡的余额行，账号列表秒出。
- 附带澄清：另一处「账号栏位消失」是面板卡片右侧开关的**隐藏功能**
  （settings.json 的 `hiddenModelLists`），数据并无丢失 —— 关掉开关 = 模型选择器
  里隐藏该账号栏位 = 空目录。

### 硬约束

| 约束 | 原因 |
|---|---|
| summary 不得发起任何上游请求 | 它是面板首屏；被网络拖住 = 面板「消失」 |
| `balance: null` = 未拉取，客户端必须懒加载补 | 旧语义「失败」会让客户端放弃补拉 |
## 0.6.6 — 彻底放弃自动重启：被火绒判毒是正确行为

### 症状

`scripts/restart-dsh.ps1` 被**火绒报毒**。同时按钮点了依然没反应（日志缺失或
停在半途）。

### 根因（两层，都实测确认）

**安全层（报毒是对的）**：为了让重启在宿主死后还能继续，脚本先后叠加了
`Start-Process`、`cmd /c start`、**计划任务**（脱离 Job Object 的唯一可靠手段）、
`-ExecutionPolicy Bypass`、隐藏窗口、往临时目录写 .cmd 再执行、强制结束进程 ——
这组特征与恶意软件的持久化/提权手法**高度重合**。AV 拦它不是误报。

**技术层（本来就走不通）**：脚本作为宿主子进程落在宿主的 **Job Object** 里
（Electron 建进程树时创建，`KillOnJobClose`），宿主一死脚本被杀 ——
日志反复停在 `forcing pid N` 之后没有下文，就是这个。能逃出 job 的手段
（计划任务）恰是 AV 最敏感的那类：**技术上可行的方案 = 安全上不可接受的方案**。

排查中还踩掉三个坑（均已记录在案）：
脚本无 BOM 时 PowerShell 5.1 按 GBK 解码 → 解析失败且**零日志**；
`$pid` 是只读自动变量（赋值即抛错）；`ProcessStartInfo.ArgumentList`
在 .NET Framework 里不存在（5.1 崩）。

### 修复（0.6.6）：改为「只给指引，不执行」

- **插件不再 spawn 任何进程**。`/restart-cdp` 改为返回用户可直接复制的启动命令：
  `{mode, command, port, note}`；`debugPort` 缺省 = 普通重启（不带端口）。
- **`scripts/restart-dsh.ps1` 重写为无害的指引生成器**：只读定位宿主 exe
  （从运行中进程读路径 / 查常见安装位置，不结束不修改任何进程）、打印启动命令、
  可选把命令写到插件 dataDir。无计划任务、无隐藏窗口、无临时脚本、无执行策略绕过。
- **面板按钮改为「获取指引」**：点击展示命令块（等宽、`user-select:all` 点一下全选），
  由用户自己退出并重开 DSH。
- **新增安全契约测试**（`tests/restart-script.test.mjs`）：禁止
  结束进程 / 计划任务 / 隐藏窗口 / 编码命令回到脚本里 —— 每条对应一个真实误判特征。

### 硬约束

| 约束 | 原因 |
|---|---|
| **插件永远不杀宿主进程** | AV 判毒是正确行为；技术上 Job Object 也会让脚本必死 |
| 重启指引只含「退出后手动执行一条命令」 | 与官方 `app.relaunch()` 等效，由用户完成 |
| 脚本必须带 UTF-8 BOM | 无 BOM 时 5.1 按 GBK 解码中文注释 → 解析失败且零日志 |
| 测试锁死「无结束进程/计划任务/隐藏窗口」 | 防止将来有人为绕 Job 把高危手段加回来 |

## 0.6.4 — 「重载插件」不等于「开调试端口」；拨盘左文右钮

### 症状

- 面板把重启按钮写成 **「以调试模式重启」**，而且只在 captcha 不可用时出现 ——
  暗示「普通模式不能重启」。**这是错的**：装了/更新了插件，任何模式下重启都生效，
  与 `--remote-debugging-port` 毫不相干；调试端口只是**领 captcha 时的额外需求**。
- 服务端 `POST /restart-cdp` 无条件 `debugPort ?? 9229`，等于用户只想重载插件
  也被偷偷开了调试端口。
- 「自动领取」拨盘是**开关在左、说明在右**，与上面那排「标签 … 按钮」的右对齐列
  错位，视觉上是歪的。

### 修复（0.6.4）

- **面板区分两种重启**（都走两段式确认）：
  | captcha 状态 | 按钮 | 实际行为 |
  |---|---|---|
  | 可达 | `重启` | 普通重启：重载插件，**不带**端口 |
  | 不可达 | `开调试端口重启` | 带 `--remote-debugging-port` 重启 |
  两者都会变成 `确认重启？会中断任务` 才执行。
- **`restart('plain')` / `restart('debug')`**：`plain` 不传 `debugPort`；
  `debug` 才传 `captcha.debugPort`。
- **服务端语义修正**：`debugPort` 缺省 = 普通重启（不再 `?? 9229`）；
  显式传才开 CDP，非法值仍 400。响应里普通重启不下发 `debugPort`。
- **脚本支持普通重启**：`-DebugPort 0`（或不传）= 不带端口。
  普通重启**不等端口、不验 CDP**（没端口可等），改为确认主进程重新起来；
  `Start-Host` 在 `Port <= 0` 时还会**剥掉原 argv 里已有的**
  `--remote-debugging-port`（用户此刻不想要端口）。
- **拨盘左文右钮**：说明文案在左（`flex:1`），开关在右（`.zsp-toggle` 自带
  `margin-left:auto`），与上方按钮列同一条右对齐线。

### 硬约束

| 约束 | 原因 |
|---|---|
| 「重载插件」不得要求调试模式 | 两者无关；要求调试模式会让用户误以为必须开端口 |
| `debugPort` 缺省 ≠ 9229 | 缺省必须表示「普通重启」，否则等于偷偷开调试端口 |
| 普通重启不等端口 | 0 号端口等 15 秒纯属白等 |
| 拨盘开关放右 | 与上方按钮列共用右对齐线，放左会错位 |

## 0.6.3 — 修好重启脚本（对照 DSH 官方 app.relaunch 语义）+ 重启二次确认

### 症状

面板「以调试模式重启」永远失败：宿主被杀掉又原样起来（不带 CDP 端口），
`captcha.reachable` 仍是 false；有时甚至把宿主搞成半死状态。

### 根因（实测进程树 + app.asar 反编译，不是推测）

**官方重启长什么样**（`D:\software\dsh\resources\app.asar`）：

```js
// 恢复面板的 restart / 菜单项
restart: () => { app.relaunch(); quitWithoutConfirmation(); }
// quitWithoutConfirmation 仅置 skipQuitConfirmation = true 后 app.quit()
```

即：**优雅退出 + 原样重放 argv**。我们没法在插件里调 `app.relaunch()`
（宿主未把该能力暴露给插件），只能在进程外等效实现 —— 而旧脚本三处都错了：

| # | 旧实现 | 后果 |
|---|---|---|
| ① | 主进程判定 `CommandLine -notmatch '--type='` | 把 `DeepSeek Harness.exe --expose-internals … dsh-desktop-host\lib\index.js` 这个 **host 子进程**和 `runner.js` 一起当成主进程；杀完 UI 主进程还在 |
| ② | 杀完立刻 `Start-Process` | 宿主有 `claimDesktopSingleInstance()` / `requestSingleInstanceLock()`：**第二个实例只会触发 second-instance（聚焦已有窗口）然后自己 quit()，命令行参数完全不生效** → `--remote-debugging-port` 永远带不上 |
| ③ | `-Force` 秒杀，不确认进程真的消失 | 单实例锁可能仍在，拉起必被吞 |

实测进程树（本机）：主进程 `15828`（命令行只有 exe）、host `28128`
（`--expose-internals`）、runner `13776/34120`、Chromium 子进程
（`--type=gpu-process|renderer|utility`）。旧规则会把 `28128/13776` 误判为主进程。

### 修复（0.6.3）

- **`scripts/restart-dsh.ps1` 按 app.relaunch 语义重写**：
  1. `Test-IsMainProcess`：排除 `--type=` / `dsh-desktop-host` / `runner.js` /
     `--expose-internals`；多候选时取「不是任何候选子进程」的根（实测唯一命中 `15828`）；
  2. `Stop-MainProcessGracefully`：先 `CloseMainWindow()`（= 用户点 X，走 before-quit），
     超时才 `-Force`，**并且无论哪条路径都等到 PID 从进程表消失**；
  3. 清理残留子进程 → `Wait-PortFree` 确认端口真空出来；
  4. `Start-Host`：**原 argv + 追加 `--remote-debugging-port`**（等效 relaunch 重放），
     已有的不重复加；
  5. `Test-Cdp` 45s 轮询验证；失败则**不带端口**重新拉起（不让用户卡在「应用没了」），
     并以退出码 2 报告。
- **重启二次确认（面板 + 服务端）**：
  - 面板两段式：`以调试模式重启` → `确认重启？会中断任务`（`data-danger` 红色），
    成功后提示「约 N 秒后可用；**所有正在运行的任务都会中断**」；
  - 服务端 `POST /restart-cdp` **要求 `body.confirm === true`**，否则 400 并回
    `{requiresConfirm: true, consequence: 'kills-host-and-interrupts-tasks'}` ——
    脚本/旧页面/误触都不该悄悄把宿主干掉；
  - `waitSeconds` 默认从 3 改为 2（只等响应写完，不再赌会话空闲）。

### 硬约束

| 约束 | 原因 |
|---|---|
| 主进程判定必须排除 `--expose-internals` 与 `runner.js` | 否则杀错进程，单实例锁不释放 |
| 拉起前必须**等 PID 消失 + 端口空出** | 单实例锁会让带参数的新实例静默 quit |
| 新实例必须**重放原 argv** | 等效 `app.relaunch()`；只给 exe 会丢掉用户原有启动参数 |
| 重启端点必须要求 `confirm: true` | 它会中断所有任务，代价必须显式确认 |

## 0.6.2 — 移除手工输入 plan_id 的组件

### 语义

领取面板经历了三个版本，这是收敛后的最终形态：

| 版本 | 形态 | 为什么不行 |
|---|---|---|
| 0.5.3 及以前 | 查 preview 列表 → 有才显示领取按钮 | preview 恒空，按钮永不出现 |
| 0.5.4 | 用户手抄 plan_id 填输入框 | **用户无从得知 plan_id**；抄错/过期 → 白烧一次 captcha |
| 0.6.0 | 探测按钮自动填输入框 | 半自动：填进去的是「可被改坏」的可变状态 |
| **0.6.2** | **展开即自动探测 → 可领取时直接给「领取」按钮** | — |

### 修复（0.6.2）

- **删掉 plan_id 输入框**（`client.js` ClaimSection）：plan_id 改由探测结果
  `state[id].plans[0].planId` 直接驱动，**只读展示**（`.zsp-plan-id`，等宽、
  可选复制）。没有手输路径 = 不存在「填了个过期 id 白烧 captcha」。
- **删掉「探测」按钮**：探测在展开时由 `useEffect` 自动跑（零成本 GET），
  按钮只是让人多点一次。无活动时「领取」按钮禁用并给出原因。
- 多个活动时展示「等 N 个活动」提示，实际领取 priority 最高的那个。
- 删除遗留的临时探针脚本 `scripts/tmp-preview-probe.mjs`（读真实账号库调试用，
  从未入库）。

### 硬约束

| 约束 | 原因 |
|---|---|
| **不恢复 plan_id 输入框** | 手输只会填错/填过期；探测零成本且权威 |
| plan_id 只读 | 它来自服务端裁决，不该是用户可编辑的本地状态 |

## 0.6.1 — 自动领取改为面板开关；探测始终自动

### 语义收敛（用户明确要求）

0.6.0 把自动领取做成 `config.autoClaim.enabled`——只能改配置文件 + 重启。
但这两件事的**成本完全不同**，不该共用一个开关：

| | 探测（发现 plan_id） | 领取（花掉活动资格） |
|---|---|---|
| 网络成本 | 一次 GET | 一次 POST |
| 稀缺资源 | **零**（不烧 captcha） | **一次设备 captcha** + 占用活动名额 |
| 是否该自动 | 是 | 用户说了算 |

于是：**探测永远自动**（面板展开即探测、CLI `claim` 直接探测），
**领取是可开关项**。

### 修复（0.6.1）

- **面板「自动领取」拨盘**：ClaimSection 顶部常驻，开/关即时生效，位置写入
  `settings.json`（重启后保持）。开启时显示「已记录 N 个活动，不会重复领」。
- **控制器常驻**（`lib/assemble.js`）：`createAutoClaim` 不再只在 config 开启时
  创建；`ctx.timer.interval` 无条件挂载，`enabled=false` 时 tick 空转 ——
  **拨盘切换不需要重启宿主**。这是本次的关键点：0.6.0 的「开启才注册」会让
  面板拨盘必须重启才生效。
- **初值优先级**：`settings.json`（拨盘最后位置）> `config.autoClaim.enabled`。
  配置文件仍是「首次启动的默认值」，面板拨动后以面板为准。
- **面板展开自动探测**：`useEffect` 在展开时对每个账号探测一次（已探测的跳过），
  用户不用再点「探测」按钮。
- **新增 `POST /api/zcode-start-plan/auto-claim {enabled}`**；`/summary` 下发
  `autoClaim: {enabled, seenCount, lastRunAt, lastError}`。
- `Toggle` 增加可选 `label`：拨盘的 aria-label 不能沿用「在模型列表中显示这一栏」。

### 硬约束

| 约束 | 原因 |
|---|---|
| 自动领取轮询**必须常驻注册**，不能「开启时才注册」 | 否则拨盘要重启宿主才生效 |
| `tick()` 首行判断 `enabled` | 关着时空转零成本，且绝不代替用户花资格 |
| 拨盘位置落 `settings.json` 而非 config | config 改动要重启；面板开关必须即时 |

## 0.6.0 — 活动 plan_id 自主探测 + 可选自动领取

### 症状

0.5.4 把领取改成「填 planId 直接 claim」后，用户**无法得知 plan_id**——
它只存在于 ZCode 官方客户端活动页里，面板与 CLI 都没有获取途径。

### 根因（ZCode 客户端 3.16.3 反编译实证，不是推测）

活动发现的真实链路是**营销投放**，与 `billing/preview` 完全无关：

```
GET /api/v1/marketing/touch?seq=<n>          ← 官方 createMarketingTouchService.query()，约 10 分钟一次
  → {code:0, data:{server_time, deliveries:[{
       campaign_id, priority,
       resource_position: "banner"|"popup",
       banner|popup:{ buttons:[{ text:{content}, action:{type:"claim_zcode_plan", args:{plan_id}} }] }
     }]}}
GET /api/v1/marketing/touch/action（POST {campaign_id, action_type}）  ← 点击统计，纯上报
POST /api/v1/zcode-plan/billing/claim {plan_id} + captcha 头            ← 真正领取
```

`plan_id` 就写在投放按钮的 `claim_zcode_plan` action 里——**官方客户端从来不需要
用户抄 plan_id**，它按按钮点击。`/billing/preview` 全天 0 次调用，恒空。

### 修复（0.6.0）

- **`fetchClaimablePlans` 改走 `marketing/touch`**（`lib/upstream-api.js`）：
  从投放按钮提取 `{planId, campaignId, priority, name}`，同 planId 去重取高
  priority，priority 降序。⚠ 请求头必须带 `X-Client-Language: zh-CN`（服务端按
  语言过滤投放）；**GET、零 captcha**——发现活动不烧任何稀缺资源。解析失败
  一律返回 `[]`（投放抖动不该让领取流程崩掉）。
- **面板「探测」按钮**：每账号一行「探测」→ 自动填最高优先级的 plan_id，
  其余显示在提示里；探测结果与领取状态分列展示。
- **`config.autoClaim`（默认关）自动领取**（`lib/auto-claim.js`）：
  定时（默认 30 分钟，下限 5 分钟）扫全部启用账号的投放 → 发现**未见过**的
  planId 才 mint captcha 领取。`0`（成功）/`1003`（已领过）/`1005`（领完）
  三种终态码记入 `seen` 并持久化到 `dataDir/auto-claim-state.json`；
  captcha 失败与网络异常**不记**（下轮重试，与官方「原地重试消化 CDN 抖动」
  同策略）。⚠ 为什么必须记集合：投放会持续存在数天，不记的话每 30 分钟就
  白 mint 一次 captcha 吃一次 1003。官方点击后还会上报
  `marketing/touch/action confirm`（纯统计，已照做）。
- **`/claimable` 语义修正**：保留路由（面板探测用），返回
  `{plans:[{planId, campaignId, priority, name}]}`；不再有「preview 恒空」的死路。
- **CLI `claim`**：直接受益于新发现端点——现在能自主找到活动并领取，
  不再依赖「活动页手抄」。

### 硬约束（不要改回去）

| 约束 | 原因 |
|---|---|
| 发现必须走 `marketing/touch`，不许回 `billing/preview` | preview 恒空（官方 0 次调用） |
| 请求头必须带 `X-Client-Language: zh-CN` | 服务端按语言过滤投放，缺省可能空 deliveries |
| 终态码 `{0,1003,1005}` 之外不记 seen | captcha 稀缺；1003/1005 是「无蜡可蜡」，重试无意义 |
| autoClaim 下限 5 分钟 | 官方投放刷新约 10 分钟；更频繁只有白扫 |

## 0.5.5 — 3009 并发限流：忙标记让统一选号绕开忙账号

### 症状

一个账号触发 `3009`（并发限流）后，**统一选号路由**（不带账号后缀）发起的后续请求
仍然先撞这个忙账号：本请求内只对同一账号退避重试（1.5s/3s，共 4.5s），穷尽后直接抛
`PROVIDER_ERROR`——哪怕池里其它账号完全空闲；跨请求也不留任何痕迹，下一个请求再从
忙账号开始，白吃一轮退避。并行开多个会话时，所有请求串行叠加在同忙账号上。

### 根因

`plan-client.js` 的 3009 处置是「退避重试、**不换号**」（照抄参考实现），而 1005 的
处置是「标号 + 换号」。3009 与 1005 的区别只在于**时长**：前者秒级瞬态、后者持续到
当日重置。把「不换号」绝对化，等于让瞬态忙锁死整个请求与后续请求的选号起点。

### 修复（0.5.5）

- **忙标记（软优先级，不是硬过滤）**：`AccountPool` 新增进程内
  `markModelBusy` / `isModelBusy` / `clearModelBusy` / `busyCount`
  （`"${accountId}|${modelId}"` → busyUntil，60s 窗口 = `MODEL_BUSY_TTL_MS`）。
  ⚠ **刻意不落库**：忙是秒级瞬态，写库只会让重启后残留过期标记；
  额度用尽那种要跨重启的状态才落 `model_rate_limits`。两者**分字段**，
  互不污染 —— 3009 绝不能把账号冤枉到「当日限流」。
- **`pool.pick` 两档选号**：第一档「启用 + 未限流 + 不忙」按手动顺序取第一个
  —— 「另一个账号空闲时，请求路由到空闲账号」就靠这一档；第一档为空时
  **放宽忙标记**回落到忙账号排队（限流标记仍硬过滤，绝不捞回）。
- **3009 处置改为「标记 + 退避 + 穷尽换号」**（`plan-client.js` 两处：非 200
  与 HTTP 200 包裹错误）：命中即打忙标记；退避（1500/3000ms）穷尽后
  `tried.add` + 换下一个账号；**钉定路由（`-acct-` / `@acct:`）语义不变
  —— 绝不换号**，持续 3009 报 `RATE_LIMIT`（带账号昵称与出路提示）。
- **成功命中即清忙标记**：退避期间账号已空闲，别让后续请求白白绕开它。
- **报错分型**：忙导致的「选不到号 / 全部穷尽」报 `RATE_LIMIT` 且提示
  「稍后重试」（瞬态），额度用尽仍报 `QUOTA` 且提示等次日重置 —— 混用会
  把人带去错误的排查方向。上一轮换号原因由 `lastSwitchReason` 记录
  （外层循环的兜底文案不再无条件覆盖 3009 文案）。

### 为什么不是「3009 直接换号」

3009 是**并发**限流：同一账号同时只允许 N 路请求。多会话场景下忙账号往往
几百毫秒后就空闲，立刻换号会把手动排序置顶的账号边缘化（下次它又不忙了，
优先级却回不来——和「限流重置最早者当选」破坏拖拽语义同款问题）。
退避重试保住「手动顺序即优先级」，忙标记保住「并行请求不互相堵」，
穷尽换号保住「单请求最终有产出」——三者各取所需。

## 0.5.4 — 领取改为「直接 claim」：preview 是个从未被调用的端点

### 症状

面板「赠送额度」区永远显示「暂无可领取的活动」，领取按钮**从不出现**；
但用户在 ZCode 客户端里能看到并成功领取活动（`ZCODE GLOBAL BUILD`）。

### 根因（来自官方客户端日志的实证，不是推测）

分析 `~/.zcode/v2/logs/2026-10-28.log`（2962 次 RPC 调用）的**全天方法名统计**：

| RPC | 次数 | 含义 |
|---|---|---|
| `coding-plan-subscription.getManualClaimPlanPreviews` | **0** | 即 `/billing/preview` —— **官方客户端从不调用** |
| `coding-plan-subscription.claimManualPlan` | 1（用户点击时） | 即 `/billing/claim` |
| `marketing-touch.query` | 29（约 10 分钟一次） | 活动曝光候选来源 |

领取时刻的完整时序（21:00:41）：

```
21:00:40.989  captcha attempt.start (source: send_preflight)
21:00:41.178  resource.failed ×4  ← 阿里云 CDN [prefix].captcha-open.aliyuncs.com
21:00:41.549  attempt.end outcome=success（第一次是 error，重试后成功）
21:00:41.741  claimManualPlan OK (193.6ms)
```

⇒ 官方客户端**从不预判有没有活动**，点按钮就直接 claim，用服务端返回的
`code`/`msg` 告诉用户结果。我们的 `preview` 恒空，于是按钮永远不出现。

### 修复

- `/claim` **语义变更**：`planId` 必填，不再先查 preview；直接调 claim，
  业务码**原样回传**（`0` 成功 / `1003` 已领过 / `1005` 领完），
  不再翻译成含糊的「失败」；
- **captcha 失败原地重试一次**：对应官方「按两次才领到」的根因
  （CDN 首轮抖动是常态）。只重试一次 —— mint 有独立退避闸门，无限重试烧设备信誉；
- `client.js`：`ClaimSection` 从「查看可领取 → 列表 → 领取」改为
  **输入 `plan_id` + 直接领取**，结果如实显示服务端业务码；
- `/claimable` 路由**保留**（preview 语义待进一步求证），但**不再作为领取前置**。

### 与「按两次」「没领到」两条用户反馈的对齐

| 反馈 | 实测对应 |
|---|---|
| 有时要按两次 | `send_preflight outcome=error` → 6 秒后 `success`；CDN 首轮 4 次 `resource.failed`。已在服务端加重试一次 |
| 这次没领到是领完了 | `claimManualPlan` 返回 RPC OK（HTTP 层成功），业务层名额已空。现在面板会显示 `code 1005` 而不是含糊失败 |

### 测试

136 个用例（+4）：`/claim` 不碰 preview、缺 planId 给 400、captcha 重试一次成功、
`1005` 业务码原样回传、`ClaimSection` 源码不含 `/claimable`。

## 0.5.3 — 出处声明：身份块文本的源头是 Apache-2.0 的开源 ZCode

### 为什么补这条

`lib/anthropic-body.js` 的身份块（`OFFICIAL_CLI_PREFIX` / `OFFICIAL_STABLE_SECTIONS`）
此前声明"移植自 bonus-plan-4-open-zcode"，而那个仓库**无许可证**——审计时说不清
这段逐字文本的版权归属。

### 核实结果

身份块文本与开源仓库 [zai-org/ZCode](https://github.com/zai-org/ZCode)（**Apache-2.0**，
8.3k stars，官方描述 "Z.ai's coding agent harness"）的
`apps/zcode-cli/packages/core/src/context/sections/identity.ts` **逐字一致**：

- `OFFICIAL_CLI_PREFIX` ≈ `buildIdentityPrompt()` 的 intro（"You are ZCode, an interactive coding agent"）
- stable 段的 SECURITY_NOTICE ≈ 同文件 `SECURITY_NOTICE` 常量（逐字符，含 em-dash）
- `# Harness` 块 ≈ 同文件 `buildHarnessBlock()`（连 `\u2014` 转义都对得上）

历史上经 bonus-plan / a137460387/zcode2api 从官方闭源 bundle 反解（当时开源仓库
尚未放出或未被注意到）；现在源头公开，出处升级为 Apache-2.0 仓库。

### 合规含义

- Apache-2.0 → GPL-3.0-or-later：FSF 确认单向兼容，无需换许可证；
- 唯一义务是保留版权与许可声明 —— 已在 README「许可」节建立**四级出处表**
  （zai-org/ZCode / bonus-plan / plugin-manager / workbuddy），
  逐项写明参考了什么、许可证状态、对我们的约束；
- `lib/anthropic-body.js` 的常量头部补了同样的出处注释。

### 与无往来同源项目的关系（审计时被问过）

存在同源兄弟项目（双方参考同一个 bonus-plan），**代码零往来**：它走"ZCode 壳内桥接"
（部署开源 ZCode 实例 + HTTP 桥），本插件走"进程内直连"。它声称"裸 HTTP 直连必 3012、
走会话链路是唯一解"，与本插件直连成功的事实矛盾；合理解释是时间差（其实验集中于
2026-09-28 前后）与设备身份策略差异（它复用壳的真实 X-Device-Mid，本插件生成独立
mid + 官方身份块）。双方结论不宜互相套用。

## 0.5.2 — 额度到期时间（绝对时间 + 相对时长）

### 需求

面板只知道「还剩多少」，不知道「什么时候作废」。免费额度按自然日结算，
到点不清零就会被误当成 bug 排查。

### 数据来源（实测）

| 字段 | 位置 | 语义 |
|---|---|---|
| `balances[].expires_at` | 每个额度桶 | **该桶**的到期时间（主号两个桶都是当天 23:59:59 +08） |
| `plans[].ends_at` | 计划级 | 未生效权益所在的 plan 整体作废时间（示例账号是次日 09:00） |

⚠ 两个都是**秒级**。0.4.x 的 `fetchBalance` 直接 `num(item.expires_at)` 存了原值，
毫秒语义的下游一用就会显示 1970 年 —— 这次统一用 `toEpochMs` 归一。

### 实现

- `fetchBalance`：桶的 `expiresAt` 归一到毫秒；顶层 `expiresAt` **只汇总还有余额的
  桶**的最早到期时间（把一个空桶的到期当成额度到期是误导）；
  `pending[]` 带上所属 plan 的 `endsAt`；
- `manage-routes`：`/summary` 与 `/balance` 透传 `expiresAt`（`pending` 里也带）；
- `client.js`：
  - `QuotaMeter` caption 变成
    `剩余 4298278/8000000 · GLM-5.3 · 23:59 到期（1 小时 20 分后）`；
    未生效的为 `23:00 起可用 · 10/27 09:00 到期（10 小时后）`；
  - 新增 `formatRemaining()`：`不到 1 分钟` / `N 分钟后` / `N 小时 M 分后` /
    `N 天后` / `已过期`。绝对时间靠 `formatEffective`（今天只给时刻、跨天带日期）。

### 测试

- `fetchBalance` 3 个：秒→毫秒、只用有余额的桶汇总、全用光时不给顶层 `expiresAt`、
  未生效权益带 plan 的 `endsAt`；
- `formatRemaining` 8 个边界；`QuotaMeter` 3 个（含「没有到期信息时不能出现
  undefined / NaN / 1970」）。共 132/132。

### 实测

```
主号    : 剩余 4298278/8000000 · 到期 2026/10/26 23:59:59
账号 B: pending GLM-5.3-Flash 3亿 @ 23:00 起 → 10/27 09:00 到期
          pending GLM-5.3-Flash 1亿 @ 23:00 起 → 10/27 09:00 到期
```

## 0.5.1 — 面板白屏：ClaimSection 的 hook 顺序（0.5.0 自己引入的）

### 症状

升到 0.5.0 后整个插件面板不渲染（Web UI 里那片区域空了）。服务端一切正常：
`/summary` 200、`adapterRegistered: true`、两个账号都在。

### 根因

0.5.0 在 `ClaimSection` 里把 `restart` 的 `useCallback` 加在了

```js
if (!Array.isArray(accounts) || accounts.length === 0) return null
```

**之后**。React 的规则是「每次渲染的 hook 数量与顺序必须一致」：

| 情形 | 调用的 hook 数 |
|---|---|
| 账号为空 → 走到早退 | 4（state×3 + callback×2 中的 2 个） |
| 有账号 → 继续往下 | 5（多一个 `restart`） |

宿主是异步加载的：**首次渲染必定是 `accounts === []`**（数据未到），
数据到达后变成有账号 → hook 数从 4 变 5 → React 抛
`Rendered fewer hooks than expected` → **整块面板卸载成空白**。

### 修复

把 `restart` 移到早退**之前**，并加注释说明「所有 hooks 必须在任何早退之前」。

### 回归闸

`tests/client-panel.test.mjs` 的 fake React 改成**带 hook 计数**的桩：
同一个组件先后渲染时 hook 数不一致就抛错（复刻 React 的行为）。
新增用例「空账号池与有账号两次渲染，hook 数量必须一致」——
它精确复现宿主「先空后有数据」的加载序列。

已验证该闸门不是摆设：单独构造「有账号时多调一个 hook」的组件，
桩会抛出 `hook 数变化 1→2`。

## 0.5.0 — 面板一键「以调试模式重启」（领取 captcha 不再靠手抄）

### 背景（一个常被误读的约束）

**调用模型不需要调试端口** —— captcha 在推理链路里是**按需触发**的
（`plan-client` 只在被上游 `3007` 拒过、且 2 分钟记忆窗口内才 mint）。
实测：`captcha.reachable=false` 且 `captchaRequiredAccounts=0` 时，对话完全正常。

只有**领取赠送额度**必须有 captcha：claim 接口硬性要求 `x-aliyun-captcha-verify-param`，
每个 plan 一个新的。所以 0.4.9 那行「DSH 需以 --remote-debugging-port 启动」
容易被读成全局前提，文案改为明确「仅领取需要，日常调用不受影响」。

### 新增

- `POST /api/zcode-start-plan/restart-cdp {debugPort?, waitSeconds?}`：
  分离进程启动 `scripts/restart-dsh.ps1`，立刻回 200（不等重启完成）；
- `client.js` 的「赠送额度」区：`captcha.reachable !== true` 时直接显示
  **「以调试模式重启」**按钮，点了给出「窗口会关闭并自动重开」的提示；
- `GET /summary` 新增 `captcha` 字段（`mode` / `debugPort` / `reachable` / `reason`），
  **每次现探不缓存** —— 重启回来刷新必须立刻看到新状态；
- `scripts/restart-dsh.ps1`：`-Exe` 改为可自动定位（显式路径 → 运行中主进程的
  `ExecutablePath` → 常见安装位置），且**必须在杀进程之前**解析（进程一没就查不到）。

### 为什么必须分离进程

脚本的逻辑是「先睡 N 秒 → 杀掉宿主 → 拉起带参数的新实例」。若它挂在宿主的进程树里，
宿主一死脚本跟着死，就没人拉起新实例了 —— 用户会得到一个关掉的窗口。
故 `spawn(..., { detached: true, stdio: 'ignore' })` + `child.unref()`。

脚本本身带**失败回退**：CDP 端口起不来就不带参数重启，保证宿主仍可用，
所以这个按钮不会把用户锁在坏状态里。

### 测试

`tests/claim-routes.test.mjs` 增加 4 个：参数透传、非法端口 400 且**不触发**重启、
缺实现给 501（不假装成功）、实现抛错透出原因。共 123/123。

## 0.4.9 — 面板内领取赠送额度（`/claimable` + `/claim`）

### 之前的状况

`bin/cli.mjs claim` 已有完整领取逻辑，但面板没接 —— 用户必须在命令行点。
而且 `fetchClaimablePlans` 前**必须先 `reportActivation`**（不补活跃信号时
`preview` 恒空），这条约束只写在 CLI 里，面板侧一旦漏掉就会永远显示「没有活动」。

### 新增

- `GET /api/zcode-start-plan/claimable?id=`：先补活跃上报，再查可领列表；
- `POST /api/zcode-start-plan/claim {id, planId?}`：逐 plan 领取，`planId` 省略
  = 领全部；
- `client.js` 的 `ClaimSection`：面板底部「赠送额度」区，**按需展开**
  （点「查看可领取」才打上游），每账号一行：`#序号 昵称 · 可领列表 · [领取] [重新查询]`。

### 三条硬约束（都在 `/claim` 里落实）

| 约束 | 后果 | 做法 |
|---|---|---|
| captcha **一次性** | 复用同一个 param → 必得 `3007` | 每个 plan 循环内重新 `mintCaptcha()` |
| `1003` = 已领过 | 报红让用户以为失败 | 视为**幂等成功**（`alreadyClaimed: true`） |
| mint 失败不能重试 | 连环重试烧设备信誉（有冷却惩罚） | captcha 失败立刻 `break`，且**不打 claim** |

⚠ captcha 走 `deps.client.mintCaptcha`（`ZcodePlanClient` 的串行队列）而不是
新起一个 minter：面板点击与推理链路可能同时要 captcha，产出是**设备级**的，
两份会话会互相踩 CDP 页面。

### 测试

`tests/claim-routes.test.mjs`（7 个用例）：补上报后再查 preview、每 plan 换
param、`1003` 幂等、指定 planId、captcha 失败即停且不打 claim、未知账号 404、缺 id 400。

反向验证：把 captcha 提到循环外复用 → 3 条用例变红；恢复后 119/119。

### 实测

真账号跑 `/claimable`：`status 200 ok:true plans:[]` —— 上游确实没有可领活动
（不是链路错误）。有活动时面板会列出，点「领取」即可。

## 0.4.8 — 未生效额度改为「同款进度条 + 底部启用时间」

### 变更

0.4.7 把未生效额度渲染成一枚 chip；用户期望与已生效额度**视觉同构**：
一条进度条，未生效的那条底部写启用时间。故：

- 抽出 `QuotaMeter` 组件，已生效 / 未生效**共用同一形状**（同 `zsp-bar` +
  caption 结构），差别只有两处：
  - 未生效的 `data-pending` → 条纹背景 + 半透明填充（「还没到点的钱」不能看成满格实色）；
  - caption 文案：已生效 `剩余 X/Y · 计划名`；未生效 `23:00 起可用`；
- 未生效的百分比固定 **100%**：尚未启用的额度必然是满的，不参与分母计算；
- 额度大小（`GLM-5.3-Flash 3亿 tokens`）放在条下方的小字里，不再挤进 chip。

### 测试

新增 `tests/client-panel.test.mjs`：宿主注入 `React`，所以用最小 `createElement`
桩把 `client.js` 里的组件**真渲染出来**做结构断言（不是字符串匹配），
并展开函数组件节点。6 个用例覆盖：单条实色条 / 双条（一条条纹、底部带时间）/
多条 pending / 缺 total 按 0% / 企业版与错误态不画条 / 跨天时间带日期。

反向验证：删掉 `data-pending` → 2 条用例变红；恢复后 112/112。

## 0.4.7 — 面板显示「未生效的领取额度」（`balances` 不含未来权益）

### 症状

某个账号领到 `ZCODE GLOBAL BUILD`（3 亿 GLM-5.3-Flash tokens，23:00 起用），
面板卡片却显示 `剩余 0/0`——像领取失败，实际只是还没到点。

### 根因（端点没缺数据，是解析丢了）

`GET /billing/balance` 的 `data` 有**两个**集合：

- `balances[]` —— 只列**当前生效**的桶（面板原来看的就是它）；
- `plans[].entitlements[]` —— plan 的权益明细，未生效的条目带
  `effective_at`（**秒级**）与 `grant_units`。

23 点才启用的包在 22 点的 `balances` 里不存在 → 汇总自然是 0/0。
`preview`（可领活动）为空与此无关，别混淆。

### 修复

- `fetchBalance`：扫 `plans[].entitlements[]`，`effective_at > server_time`
  （缺省本地现在）且 `grant_units > 0` 的进 `pending[]`
  （`{ planId, showName, unitType, grantUnits, effectiveAt }`，按到点时间升序）；
  已生效的不收（`balances` 已覆盖）；秒级时间戳用 `toEpochMs` 归一；
- `manage-routes` 的 `/summary` 与 `/balance`：`pending` 非空才下发该键；
- `client.js`：卡片余额行下追加 chip
  `GLM-5.3-Flash 3亿 tokens · 23:00 起可用`（跨天带日期）。

### 实测

```
--- 账号 B: remaining=0 total=0 plan=-
    pending: GLM-5.3-Flash 300000000 tokens @ 2026/10/26 23:00:00 (zcode-v3-start-plan-nt-1026)
```

⚠ `effective_at` 语义是**到点即可用**，不需要再点领取；到期自动并入 `balances`。

## 0.4.6 — 面板 404：管理路由改用可选注入（`ctx.inject(['webServer'])`）

### 症状

设置 → 插件 → ZCode Start Plan 详情页，「账号池管理」下面是空白 + 红色 `HTTP 404`；
插件本身显示「运行中」、模型可选、状态工具正常。宿主日志里**一个字都没有**。

### 定位（实测，不是推测）

- `GET /api/zcode-start-plan/summary` 直接落到宿主认证层：无 cookie 时 401
  `unauthorized`（`dsh-client-connection` 的 `/api` **prefix 路由**先匹配），
  **说明这不是 401 而是路由从未注册**；
- 已安装的 0.4.4 `index.js` 把 `webServer` 从 `inject` 里移除了
  （`inject = ['llm','tools','timer']`），却又在 `assemble.js` 里用
  `ctx.webServer?.register` 探测 —— 宿主 facade **只挂声明过的服务**，
  探测必然拿到 `undefined`，整个 `if` 块静默跳过；
- 上游端点全部正常（`balance` 200、`messages` 200+业务码、`client/configs` 200），
  与本问题无关。

### 根因（两个方向都是错的）

| 写法 | 后果 |
|---|---|
| `webServer` 进硬 `inject` | headless profile 没有该服务 → 整个插件 fiber 挂起，连模型都没了 |
| 从 facade 探测 `ctx.webServer` | 未声明就拿不到 → 路由静默不注册 → 面板永远 404，日志零输出 |

### 修复

- `index.js`：`inject` 只留 `['llm','tools','timer']`；新增
  `ctx.inject(['webServer'], (webCtx) => assembled.registerManageRoutes(webCtx))`
  —— cordis **可选注入**：服务出现才注册，消失时回调内 effect 自动撤销；
  宿主 ctx 没有 `inject` 时**明确 warn**，不再静默；
- `lib/assemble.js`：`register()` 里删掉探测块，改为导出 `registerManageRoutes(webCtx)`；
  路由注册统一走 `webCtx.webServer.register`，并把每条注册结果打日志
  （`管理路由已注册：12 条`），`webServer`/`pool`/`adapter` 缺任何一个都会 warn 出具体原因；
- `runtime.adapter` / `runtime.syncAdapterRoutes`：可见性开关的回调需要在
  `register()` 之后仍能拿到适配器，故挂到 runtime 上而不是闭包私藏。

### 回归闸

`tests/e2e.test.mjs` 的 apply 用例不再假装 `ctx.webServer` 在 facade 上，
改为提供 `ctx.inject` 模拟宿主可选注入，并断言 **12 条 exact 路由**真的进了路由表
（其中 `/summary`、`/login/start`、`/login/poll` 必须存在）。
反向验证：把注册那行注释掉 → 断言报「实际 0」；恢复后 93/93。

## 0.4.5 — 面板开关列对齐 + tooltip 去动态化

### 症状

三颗「显示在模型列表」开关（各账号栏 + 「统一选号」行）不在同一条竖线上：
卡片内的开关贴卡片内边距，统一行的开关贴整行右缘，视觉错位。

### 修复

- `.zsp-toggle` 加 `margin-left:auto`：开关统一由行内右侧推齐，不再依赖调用点
  传入的布局；
- `.zsp-unified`（统一行）补 `padding-right:13px`：统一行比卡片少一层
  「卡片边框 + 卡片内边距」（卡片侧 1+12+1+12=26px，统一行侧 13px），补差后
  三颗开关落到同一条竖线；
- `Toggle` 组件去掉按状态切换的动态 `title`（「点此隐藏/点此恢复」两套文案），
  固定为 `aria-label: 在模型列表中显示这一栏`。动态 tooltip 在开关密集时反而
  制造噪音，固定 label 对读屏与键盘用户行为可预期。

## 0.4.4 — 兜底表档位元数据 + 目录失败先用过期缓存（GLM-5.3「不支持当前档位」根因）

### 症状

给 GLM-5.3（或 Flash）选思考档位 → 立刻报「不支持当前档位」、无输出；
「暂时切换」（只选模型不动档位）就能继续。

### 根因

不是 wire 映射（`output_config.effort` 对 GLM-5.3 同样被上游接受，已实测），
而是**目录元数据瞬间缺失**：`fetchModels` 间歇失败 → `loadModels` 直接落兜底表 →
兜底表无 `reasoningLevels` → 宿主 `resolveCallWithInfo` 对显式 effort 抛
`UNSUPPORTED_REASONING_EFFORT`。selectModel 时机只弹 UI，**不进会话日志**；
诊断靠「下一个成功请求头」的 `adapterDefaults`（只有 `{"maxTokens":true}` 而无
`reasoningEffort:true` = 宿主当时手里是无档位元数据的兜底目录）。

### 修复（两处独立生效，缺一仍有窗口）

- `lib/upstream.js`：兜底表补齐 `reasoningLevels: ['low','high','max']` /
  `defaultReasoningLevel: 'max'`（与上游目录 2026-10-25 实测一致）。⚠ 以后改兜底表
  必须带档位元数据 —— `fallback-models.test.mjs` 看门（含宿主校验链仿真）；
- `lib/assemble.js`：拉取失败时**先返回过期缓存再落兜底表**。过期缓存元数据结构
  完整（只是内容旧），兜底表只给从未成功过的冷启动用。

### 诊断手法（备查）

- 会话日志 zstd 是**多帧拼接**，按 magic `28 B5 2F FD` 分帧逐段解压；
- `request/header` 的 `adapterDefaults.reasoningEffort: true` 表示宿主把该档位
  当作**默认值**注入（目录有元数据且用户未显式选档）；显式选档时它在 `config` 里。

## 0.4.3 — 图片输入：宿主持久引用 → 附件服务字节 → Anthropic base64

### 症状

Web UI 输入框上传图片后，模型表现「看不见图」（GLM-5.3-Flash 报当前模型不支持，
或带图消息发出后回答与图片无关）。

### 根因（两层，都源自宿主契约误判）

1. **图片块被静默丢弃（主因）**。宿主传给适配器的 image 块是**持久引用**形态
   `{ type: 'image', attachment: ImageAttachmentRef }`（`dsh-llm` 的 `ImageBlock`，
   rc.3 `.d.ts` 钉死），ref = `{ attachmentId:'sha256:<hex>', mediaType, width, height, bytes, name? }`
   （`dsh-attachment-local` 实测）。而 `convertContent()` 只认
   `{ source: { type: 'base64' | 'url' } }` 内联形态 —— 引用块两个分支都不命中，
   **图片无声消失**，上游收到的请求根本没有图。官方 `dsh-llm-deepseek` 的同款链路是
   `ctx.get('attachments')` → `attachments.readImageRequest(ref, target)` 拿确定性请求
   版本字节 → `Buffer.from(version.data).toString('base64')` 编成 Anthropic 块。
2. **能力声明缺口**。模型目录 `capabilities.vision` 决定 `inputModalities`：
   实测 `GLM-5.3-Flash` 为 `vision:true`，`GLM-5.3` 为空。宿主
   `dsh-api-session-controller` 在 prompt 准入时对声明不含 `image` 的模型直接拒
   （`MODEL_DOES_NOT_SUPPORT_IMAGES` → UI「当前模型不支持图片」）。GLM-5.3 发图
   必被宿主拒绝 —— 这是目录事实，不是本插件 bug；带图请改用 GLM-5.3-Flash。

### 修复

- `lib/anthropic-body.js`：新增 `imageOccurrences()`（识别引用/内联两种形态）、
  `imageBlockFromAttachment()`（字节 → base64 块，带无 Buffer 兜底）、
  `resolveImages()`（经附件服务解析引用，单张失败只降级不拖垮请求）；
  `convertContent()` 对查不到字节的引用给**占位文本**（不再静默丢弃）；
- `lib/plan-client.js`：组 body 前先 `resolveImages()`，字节经
  `resolvedImages` 传入 `buildUpstreamBody()`；
- `lib/assemble.js`：惰性回调 `() => ctx.get('attachments')` 交给 plan-client。
  ⚠ 附件服务**刻意不进 `inject`**：cordis 的 inject 是硬依赖（声明的服务缺席时
  fiber INACTIVE，插件整体不加载）；沙箱 façade 的 `ctx.get(name)` 允许未声明服务
  的只读查询（`dsh-cordis-host-runner` 的 `sandboxContext` 实证），缺席时图片降级
  占位文本，主功能不受影响。

### 测试

101 个用例全过（新增：两种图片形态识别、base64 编码、解析失败占位、附件服务
缺席/单张失败容错、端到端引用图片进入上游请求体）；`smoke-install` 26 项 PASS。
真实账号端到端：1×1 PNG 经完整链路发上游，HTTP 200 + 全事件流，模型正确报出
图片颜色（"Maroon"）。

## 0.4.2 — 面板布局：统一行置顶 + 账号区方块

- 「统一选号」行移到面板最顶上（标题行之下、添加账号之上），右侧开关与
  账号卡片的开关右对齐（`padding-right` 补偿卡片边框+内边距）；
- 全部账号卡片包进一个带边框的方块（`zsp-group`），与「添加账号」虚线框
  同一套边框样式；
- 去掉统一行的说明文本与卡片上「模型栏」文字标签：开关语义由 title
  悬停提示承担；
- 账号卡片的「使用/删除」操作按钮行尾部加一个 30px 占位（与开关同宽），
  按钮右缘与标题行右侧开关右对齐。

## 0.4.1 — 每栏右侧的「模型栏」开关

0.4.0 的统一栏位开关是一颗按钮；本版改成**每一栏最右侧一颗开关**
（iOS 风格 toggle），各自控制自己是否出现在模型选择器里：

- 面板布局 = 选择器布局：每个账号卡片标题行最右侧一颗「模型栏」开关；
  底部「统一选号」说明卡最右侧同款开关；
- 隐藏的卡片整体降透明度（`data-hidden`），状态一目了然；
- 数据通道：`POST /model-list-visible {id, visible}`（单账号栏位）、
  `POST /unified-list {visible}`（统一栏位，0.4.0 已有）；
  `/summary` 的每账号视图带 `modelListVisible`；
- 持久化：`settings.json` 新增 `hiddenModelLists`（被隐藏栏位的账号 id
  数组，默认空 = 全显示），重启后恢复；
- **隐藏 ≠ 停用**：栏位隐藏只是从模型列表里收起（空目录），路由仍在、
  钉定请求照常 —— 已选着该栏的旧会话不中断；停用仍走账号卡片的启停。

测试：93 个用例全过（新增 `setAccountVisible` 空目录/请求不受影响、
`/model-list-visible` 路由回调与校验）。

## 2026-10-25 — zcode-cli-adapter：接入 ZCode CLI + 非流式端点截断修复

### 新增 `zcode-cli-adapter/`（三个独立脚本，零新协议代码）

把 ZCode CLI（开源版，本机 v0.17.0）接到本项目的免费 plan 通道。原理与
bonus-plan-4-open-zcode 一致（本地 Anthropic 端点 + ZCode 自定义供应商），但
全部复用现有 `lib/`：

- `server.mjs`：独立进程跑 `lib/local-endpoint.js` 的 `/v1/messages` +
  `ZcodePlanClient`（无需 DSH 在跑）。端口 17899 被占自动回退随机并落盘
  `cli-endpoint-port.txt`；token 走 `resolveEndpointToken`（环境变量 → 文件 →
  新生成），**必须持久化** —— CLI 配置里的 baseURL/apiKey 指向它们；
- `register-provider.mjs`：往 `~/.zcode/v2/config.json` 的 `provider` 表原子
  写入 `custom:dsh-zcode-startplan`（`kind: "anthropic"` + `options.baseURL`
  + `models`，schema 已从官方 bundle 的 Zod 定义核实，passthrough 容错）。
  只动 provider 表、`.bak` 备份 + 同目录 rename、幂等；
- `import-zcode-credential.mjs`：从 CLI 登录态（`credentials.json` /
  config 里 JWT 形 apiKey）导入账号入池，`pool.add` 按 user_id 去重，
  device_mid 现场生成（独立设备标识，与 CLI 原生通道互不干扰）。

数据目录默认与 DSH 插件**共用**（`~/.dsh/zcode-start-plan`，SQLite WAL 多进程
安全）；DSH 插件的本地端点与本适配器默认都抢 17899，**同一时间只开一个**。

### 修复：本地端点非流式响应被截断成开头几个字（`lib/local-endpoint.js`）

`plan-client.call()` 返回的 `head` 只是**首帧切片**（读到首帧就返回，好尽早
判定零内容/业务错误），正文增量全在 `decoder` 里。流式分支正确消费了 decoder，
非流式分支只折叠了 head —— 回答被截成开头几个字（实测 `"The"`），usage 全 0。
pi-ai 路线几乎总走流式所以一直没暴露；ZCode CLI 的非流式请求一发即中。

修复：非流式先读干 decoder 余量再折叠。测试套件 92/92 通过。

### 实测（真实账号端到端）

非流式 200 完整回答 + usage；流式 SSE 事件序列完整（上游 keepalive `ping`
帧正确透传）；`--status` / 401 / 空池 500 + Anthropic 形错误均符合预期。

## 0.4.0 — 每账号一个 provider 栏位（workbuddy 模式）+ 统一选号开关

0.3.0 把钉定做在模型 id 上（`GLM-5.3@acct:<id>`）；本版改成 workbuddy 的
形态：**每个账号一个独立 provider 栏位**（`ZCode Start Plan · 主号`），
模型选择器里一栏一个账号，栏内模型固定消耗该账号额度。统一选号栏位可在
插件面板一键隐藏/恢复。

### 多路由注册（`lib/assemble.js`）

- **一个 adapter 实例服务整组路由**：`zcode-start-plan`（统一选号）+
  每个启用账号一条 `zcode-start-plan-acct-<账号id>`；
- 照抄 workbuddy 的可见性机制（`@venshell/dsh-workbuddy-connect` 源码实证）：
  provider **无条件注册**，隐藏栏位 = `listModels` 返回**空数组**
  （宿主过滤没有模型的分组）—— 路由始终可达，老会话不断，登录/开关在
  启动后发生也不需要重新注册；
- 账号增删/启停/统一栏位开关 → `registerAdapter` 返回的
  **`handle.replace(routes)` 原子换路由**（rc.3 的
  `AdapterRegistrationHandle.replace`，`commitRoutes` 内自动广播
  `llm/adapters-updated`，模型选择器随即重拉）。

### 路由级钉定（`lib/adapter.js` / `lib/plan-client.js`）

- `stream(options)` 按 `options.provider` 判定账号栏位，向 plan-client 传
  `pinnedAccountId`；钉定优先级：**provider 路由 > `@acct:` 后缀**；
- `providerInfo` 对账号路由返回「ZCode Start Plan · 昵称」（宿主
  `prepareRoutes` 硬契约：`info.id === provider` 且 name 非空 —— 已删账号
  也回退出合法 name）；
- `listModels(provider)`：账号栏位 = 基础模型目录 + description 带该账号的
  额度/限流状态；停用/删除的账号 = 空目录（栏位隐藏）；
- `resolveModel` 的 `id` 与请求**原样一致**（`normalizeModelInfo` 的
  `INVALID_MODEL_INFO` 硬契约），0.3.0 的 `@acct:` 后缀 id 仍原样放行；
- plan-client 路由级钉定与 0.3.0 语义一致：绝不换号、额度尽报 QUOTA
  （消息带账号昵称）、先标「账号×模型」限流再报错。

### 统一选号开关（面板）

- 插件详情页新增「隐藏/显示统一选号栏位」按钮；隐藏后模型列表只留
  每账号一栏，统一路由保留（空目录），老会话不受影响；
- 状态持久化在 `<dataDir>/settings.json`（`unifiedModelList`），坏文件按
  默认值（显示）处理；管理路由新增 `POST /unified-list {visible}`，
  `/summary` 返回 `unifiedModelList` 字段。

### 配置更名

- `pinnedAccounts` → `accountProviders`（同义更名；**旧名仍被接受**，
  新名优先）。0.3.0 的 `@acct:` 模型 id 编码不变，老会话继续可用。

### 测试

- 92 个用例全过（多路由派生互逆、providerInfo 契约、空目录可见性、
  路由级钉定发对凭据、`@acct:` 兼容、QUOTA 不换号、开关路由回调）。

## 0.3.0 — 模型列表直选账号额度（钉定账号条目）

在 DSH 模型选择器里为每个启用账号生成「模型 · 账号昵称」条目（如
`GLM-5.3 · 主号`），选中即只消耗该账号的额度 —— 多会话可以同时各吃各的账号，
不再只有一个「置顶顺序」。

### 模型 id 编码（`lib/pinned-model.js`）

- 钉定条目 id：`<基础模型id>@acct:<账号id>`（如 `GLM-5.3@acct:<uuid>`）；
- 上游只见基础模型 id；`@acct:` 对上游/宿主/持久化三方无歧义，
  **编码一经发布不可更改**（会话里保存的模型名会失效）；
- 宿主契约（rc.3 `dsh-llm` 源码核实）：`listModels` 只要求 `id` 非空且
  全表不重复（`INVALID_CATALOG`），`normalizeModelInfo` 要求
  `resolveModel` 返回的 `id` 与请求原样一致（`INVALID_MODEL_INFO`）——
  复合 id 两条都满足。

### 选号（`lib/plan-client.js`）

- 钉定模式：`#pickPinned` 只取指定账号，**绝不换号**；账号缺失 / 停用 /
  凭据不可用 / 该模型限流中都以明确报错收场（各自给出路），不静默回退 ——
  回退会让「钉定」名存实亡；
- 额度耗尽（1005/1113、200 但零内容、body 为空）→ 标记该账号×模型限流
  （与面板一致）→ 报 QUOTA，消息里带账号昵称与上游原文；
- 自动模式行为不变（手动顺序、逐个试到有产出）。

### 目录与刷新（`lib/adapter.js` / `lib/assemble.js` / `lib/manage-routes.js`）

- `listModels` = 基础模型 +（启用账号 × 基础模型）钉定条目；description
  带「只消耗某账号额度 / 限流至 HH:mm」提示；停用账号不出条目；
- 账号变更（面板增删/启停/置顶/改名/登录入池）→ 管理路由 `onChanged` →
  `ctx.llm.emitAdaptersUpdated()` → 选择器自动重拉模型目录；
- `AccountPool.get(id, { withCredentials })` 新增（plan-client 按钉定 id 取号）。

### 配置

- `config.pinnedAccounts`（默认 `true`）：关掉后模型列表回到只有基础模型。

### 测试

- 88 个用例全过（新增 `tests/pinned-models.test.mjs`：编解码、目录契约、
  resolveModel 幂等、钉定只打一发、额度尽报 QUOTA 不换号、账号已删不回退）。

## 2026-10-24 — 适配 dsh 0.2.1-rc.3：finish chunk 形状修正

### rc.2 → rc.3 差异审查结论

对插件触达的全部宿主包（`dsh-llm` / `dsh-tools` / `cordis` / `cordis-plugin-loader` /
`cordis-plugin-timer` / `dsh-host-webserver` / `dsh-llm-pi-ai` / `dsh-llm-retry` /
`dsh-client-ui-renderer` / `dsh-client-ui-plugin-manager` / `schemastery` / `cosmokit`）
做了 rc.2 与 rc.3 的全量 `.js` SHA256 对比：**运行时零差异**。rc.3 只是补齐
`.d.ts` 类型声明 —— 所以本次「适配」的实质是：用官方类型把此前靠猜的契约钉死，
修正其中一处不一致。`peerDependencies` 抬到 `^0.2.1-rc.3`（includePrerelease 语义下
该区间继续覆盖同族的后续 rc）。

### finish chunk 形状（修复点）

官方 `FinishReasonMap`（`dsh-llm/lib/types/types.d.ts`，rc.3 新增）钉死终止块契约：

```
{ type: 'finish', reason: FinishReason }
FinishReason =
  { kind: 'stop' } | { kind: 'tool-calls' } | { kind: 'max-tokens' }
| { kind: 'aborted', failure } | { kind: 'error', failure }
```

- 宿主 `BlockAssembler` 读 **`chunk.reason`**（`this._finish = chunk.reason`），
  agent-loop 再按 `finish.kind === 'error' | 'aborted'` 判错。
- 之前发的是 `{ kind: 'error', failure }`（kind 在顶层、没有 `reason` 包裹）：
  宿主读到 `reason === undefined` → 默认 `{ kind: 'stop' }` ——
  **流内错误被静默吞成正常结束**，重试与错误上报全部失效。正常路径碰巧能跑
  （`undefined.kind` 不落入错误分支），所以一直没暴露。
- 修复：`stream-translator.js` 的 `finish()` / `mapStopReason()` 与
  `adapter.js` 的 catch 路径统一改为 `reason` 包裹对象；
  `mapStopReason` 返回 `{ kind: 'max-tokens' }` 等对象（此前返回 `'length'`
  这类字符串，且 `'length'` 不是合法 kind —— 宿主的合法值是 `'max-tokens'`）。
- 契约级测试（`tests/assembler-contract.test.mjs`）新增断言：
  `finish.kind` 必须为 undefined（kind 只能在 `reason` 里）。

### rc.3 类型文档揭示的可选能力（暂不用，留档）

- `AdapterRegistrationHandle.replace(providers)`：原子换路由，将来配置热改可省
  「先撤销再注册」的空窗；
- `LlmResolvedModelInfo.systemPromptUpdate: 'in-history'`：若上游确认改 system
  不破缓存，声明它可改善长会话缓存命中；
- `TokenUsage.totalTokens` / `reasoningTokens`：可选补全用量字段。

## 2026-10-24 — 工具调用参数保真

- 历史回放中，DSH 保存的工具参数是原始 JSON 字符串；发给 Anthropic Messages 上游前必须转成 `tool_use.input` 对象。
- 流式 `tool_use` 的 `content_block_start.input` 可以直接携带完整参数；没有后续 JSON 增量时必须保留它，有增量时以增量为准。
- 定向回归测试覆盖上述两种形态。长会话中的实际效果仍需在 DSH 运行时验收。

## 0.2.0 — 账号池管理面板

在 Web UI 的官方插件详情页提供账号池的可视化管理：账号列表（渠道/状态/限流/最近错误）、
余额条、**使用中账号选择**、删除，以及面板内双渠道登录（bigmodel / z.ai）。

### Host 侧（`lib/manage-routes.js`，经 `lib/assemble.js` ④ 接线）

- 照抄 `@linxin666/dsh-client-ui-plugin-manager` 的实证宿主契约：
  `inject: ['webServer']` + `ctx.webServer.register({ kind: 'exact', path, handler })`；
- loopback 栅栏（socket 地址 + Host 头都校验）。**不用** `node:net.isLoopbackAddress`——
  Node 22 没有该导出，静态 import 加载即崩；用 `isIP` 本地实现；
- **安全边界：任何响应不含凭据**（zcode_jwt / device_mid 不出网关），
  仅暴露脱敏视图（id / 昵称 / 渠道 / user_id 尾 6 位 / 限流标记 / 最近错误）；
- 端点：`/summary`（全量+逐账号余额）、`/balance?id=`（单账号）、
  `/set-enabled`、`/remove`、`/reset-limits`、`/reorder`、`/rename`、`/use`、
  `/login/start`、`/login/poll`（均 POST JSON，`/balance` 除外）；
- `/use` = 把账号置顶 —— 池子的既有约定是**手动顺序即选号优先级**（`pick()` 取第一个
  启用且未限流的账号），置顶即「下次请求用它」，复用 `/reorder` 的集合校验；
- 登录流：两段式设备授权（与 CLI 同一对底层函数），**`flowSecret` 只留在 Host 内存**
  （每流 10 分钟 TTL、Map 上限 8 条）；授权 URL 只接受 https；ready 时凭据组装
  与 `beginZcodeLogin` 逐字段一致，凭据不出网关；
- `AccountPool.patchAccount(id, {nickname})`：白名单只放行 `nickname`
  （`lib/pool.js`），凭据不可经此路改。

### Client 侧（`client.js`）

- `window.__ModuleLoader__.load({ id, factory })` + `require('react')`（宿主模块表）；
- 挂官方插件详情页的 `plugins.detail.section` 座位，subject 不指向本插件时返回 null
  （hooks 全部先于早退调用，顺序约束不破）；
- 样式只用宿主主题 token（`--dsw-alias-*`），组件局部 `<style>` 注入、卸载即移除；
- 头部只有一个「刷新」：`/summary` 已带每账号余额，缺失项自动逐个补拉；
- 账号卡片只有两个按钮：**使用**（置顶，使用中显示「使用中」并禁用 + 卡片描边）
  与**删除**（二次确认）；
- 「添加账号」：渠道下拉（智谱国内 bigmodel.cn / Z.AI 国际 z.ai）→ 发起登录 →
  面板内渲染授权链接（可复制，不用 `window.open` 免弹窗拦截）→ 自动轮询入池。

### 安装契约（这次「面板不渲染」的两个根因，防止重蹈）

- `package.json` 必须有 `exports["./client"]` + `files` 白名单含 `client.js` +
  `dsh.client` 段（`platform` / `immediately` / `inject: ['@deepseek-ai/dsh-client-ui-renderer']`）
  —— 缺一样宿主就不把 Client 半段下发给 Web GUI；
- client 工厂返回值要 `inject: ['slots']`，否则 `ctx.slots` 不存在；
- 本插件的安装目录（`~/.dsh/plugins/<name>`）是**实体拷贝**而非 `link:`——
  改完源码必须 robocopy 同步过去，否则宿主看到的永远是旧代码。

### 测试

80 个用例全过（含 webServer 假 ctx 的端到端接线）；
`scripts/smoke-install.mjs` 对安装位置 26 项检查 PASS；
面板渲染与操作已在真实 Web UI 验收。

## 0.1.0 — 首次可用

### 协议层（移植自 bonus-plan-4-open-zcode）

- 官方身份块（cliPrefix + stable 段）逐字复刻 —— 缺它上游返回 `3012`（**有账号冷却惩罚**）
- 首轮 user 消息插入 `<system-reminder>` 日期块（幂等）
- tools 缓存断点只打在**最后一个** tool 上（Anthropic 单请求最多 4 个断点）
- captcha「要了才取」：先不带 → 被 `3007` 拒才产出 → 2 分钟内记住 → 成功后清记忆
- 错误表：`3009` 退避重试不换号 / `3007` 换新 captcha / `3012` **绝不重试** /
  `1005`·`1113` 标号换号 / `401`·`1002` 不重试
- 上游把业务错误塞在 **HTTP 200** 里（`{"code":1005,…}`）—— 必须先识别再判定内容
- 非流式 JSON 与 SSE **分流**判定内容（用 SSE 特征串扫 JSON 会误判为空 → 误伤账号）
- 设备授权流：`oauth/cli/init` + `poll/{id}`；`expires_at` 是**秒级**需归一
- 两条登录渠道：`bigmodel`（国内 `bigmodel.cn`）/ `zai`（国际 `z.ai`），协议相同
- 领取前补 `app_launch` + `app_daily_active`（不补则 `preview` 恒为空）

### DSH 宿主契约（每一处都是「加载了却不工作」的根因）

| 契约 | 症状 |
|---|---|
| `inject` 必须写全用到的服务（`llm` / `tools` / `timer`） | 插件在列表里可见、Config 是 `schema`，但工具与模型全都没有；宿主只往 stderr 打 warning，打包态被丢弃 |
| 适配器必须实现 `providerRetryPolicy` | `adapter.providerRetryPolicy is not a function` → 路由不注册 |
| 适配器必须实现 `prepareCall` | `registration.adapter.prepareCall is not a function` → **选模型即报错** |
| `block-start` 用 `blockType`（字符串）而非 `block`（对象） | 宿主组装时 `blockType` 为 undefined |
| `block-end` 必须带完整 `block` | `Cannot read properties of undefined (reading 'type')`（**只有思考型模型立刻暴露**） |
| `tool-call-delta` 字段名是 `id` / `name` / `argumentsDelta` | 工具参数拼不上 |
| reasoning effort 必须**同时有非空 `id` 与 `name`**、`id` 不重复 | `INVALID_MODEL_REASONING` |
| Config 必须是**原生 schemastery**（`Symbol.for('schemastery')` + `type` + `meta`） | `status: 'unsupported'` → 设置页不可编辑、provider 进不了模型选择器 |
| **不要** `import '@deepseek-ai/schemastery'` | `link:` 安装下源码目录解析不到 → `ERR_MODULE_NOT_FOUND` → **宿主 host 进程崩溃**（`dsh desktop host exited with 1`） |
| 工具输出必须**无损 JSON**（紧凑序列化 + 缺省值用 `null`） | `value is not lossless JSON` → 整个工具结果被拒 |
| `apply` 必须返回 cleanup，资源用 `ctx.effect` 注册 | 禁用插件后 SQLite 句柄与端口泄漏 |

### 其他修复

- `resolveConfig` 曾把非法的 `models` 悄悄替换成默认值 → 非法配置被静默接受
- `Config.channel` 的白名单曾查错表（`cn` vs `bigmodel`）→ 合法值被拒
- 国际站轮询响应缺 `bigmodel.access_token` 曾导致登录失败 → `access_token` 降级为可选
- `expires_at` 当毫秒用 → 刚点登录就"授权超时"
- `flushStdio()` 用 `stream.write('', cb)` 在非 TTY 下**永不回调** → 顶层 await 悬空
- CLI 的 `login` 需要人工授权（长时间等待），必须取消 15 秒看门狗

### 测试

76 个用例：上游错误分类、身份块/日期块/工具断点、SSE 解码、**宿主 `BlockAssembler`
契约级复刻**、流翻译、切号策略、账号池、渠道归一、Config 校验、端到端接线。
`scripts/smoke-install.mjs` 另对**已安装**的插件跑 26 项真实接线检查。
