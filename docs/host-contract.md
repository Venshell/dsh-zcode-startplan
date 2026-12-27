# DSH 宿主契约

这一节的每一条都会让插件「看起来加载了、其实不工作」。**改动本插件前先读完。**
README 只留清单，本文记录症状、诊断过程与逐字依据。

## `ctx` 是沙箱 façade：用到的服务必须 `inject` 声明

宿主的 `ctx` **只挂 `inject` 声明过的服务**。实测（一次性诊断插件）：

```js
Object.keys(ctx)            → ['fiber']      ← 只有 fiber
ctx.llm                     → object        ← 我 inject 了它，可用
ctx.tools                   → 抛错 "cannot get property "tools" without inject"
```

**漏声明的症状**：插件在插件列表里可见、Config 状态是 `schema`（那只是 manifest 元数据，
不需要执行模块），但**工具与模型全都没有**；宿主只往 stderr 打一条 warning，
打包态下 stderr 被丢弃 —— 所以什么都看不到。

⇒ 本插件 `inject = ['llm', 'tools']`（两个硬依赖，一个都不多）；
`webServer` 走**可选注入**（见下文「账号面板路由」——写进硬 inject 会在
headless profile 挂起整个 fiber，0.4.4 的教训）。定时器服务同样走可选注入：
宿主 0.3 线注册名为 `timer`，0.4.0-rc.1 起（`cordis-plugin-timer@1.4.0`）
改名为 `std:timer`，硬声明任一名字都会在另一代宿主上把 fiber 挂成
`pending (waiting for service: …)`、插件完全不激活（#32）；两个名字都
`ctx.inject` 可选注入、谁先出现用谁，缺席只丢定期清理与自动领取轮询。

## 宿主对适配器有**三处不带可选调用保护**的直接调用

| 方法 | 何时被调用 | 漏掉的后果 |
|---|---|---|
| `providerRetryPolicy(provider)` | `registerAdapter` 时（`prepareRoutes`） | `adapter.providerRetryPolicy is not a function` → **路由不注册** |
| `prepareCall(provider, model, signal)` | 选模型后 | `registration.adapter.prepareCall is not a function` → **选模型即报错** |
| `resolveModel(provider, model)` | 校验模型时 | 同上 |

基类 `LlmAdapter` 提供了 `prepareCall` 的默认实现，但本插件**没有 extends 基类**
（避免与宿主版本耦合），所以三个都要自己补。

## chunk 形状必须匹配 `BlockAssembler`

宿主 `dsh-llm/lib/index.js` 的 `BlockAssembler` 逐字如下：

```js
case "block-start":     partials.set(index, { blockType: chunk.blockType, text: "", toolCallArguments: "" })
case "text-delta":
case "reasoning-delta": partial.text += chunk.text
case "tool-call-delta": toolCallId = chunk.id; toolCallName = chunk.name; toolCallArguments += chunk.argumentsDelta
case "block-end":       partial.block = chunk.block
```

即：

- `block-start` 用 **`blockType`（字符串）**，**不是** `block`（对象）
- `block-end` **必须带完整 `block`**（`assemble()` 直接返回它）
- `tool-call-delta` 的字段名是 `id` / `name` / **`argumentsDelta`**
- `finish` 的 kind 必须包在 **`reason` 对象**里：
  `{ type: 'finish', reason: { kind: 'stop' } | { kind: 'error', failure } | … }`
  （`FinishReasonMap`，rc.3 的 `.d.ts` 钉死）。宿主读 `chunk.reason`，
  kind 放顶层时**不炸但静默出错** —— 流内错误被吞成「正常结束」。

形状不对的症状：宿主 `chunk.block.type` 解引用 `undefined` →
`Cannot read properties of undefined (reading 'type')`。
**只有思考型模型（先出 reasoning 块）才会立刻暴露** —— 非思考模型晚一步才炸。

⇒ `tests/assembler-contract.test.mjs` **逐字复刻**宿主 assembler 做契约级测试。

## 模型元数据校验

- 每个 reasoning effort 必须**同时有非空 `id` 与非空 `name`**，且 `id` 不重复
  → 否则 `INVALID_MODEL_REASONING`（"invalid or duplicate reasoning effort metadata"）
- `defaultEffort` 必须是已声明过的 effort 之一
- `listModels` 必须返回**非空**目录，否则宿主要求"catalog membership"的入口
  （模型选择器）看不到这个 provider

## Config 必须是**原生 schemastery** schema

宿主用 `isNativeConfigSchema(config)` 判定：`Symbol.for('schemastery') === true`
+ string `type` + object `meta`。不满足就是 `status: 'unsupported'` →
设置页不可编辑、**provider 进不了模型选择器**。

⚠ **但不要 `import '@deepseek-ai/schemastery'`**：`plugin_manager` 用**软链**安装
（`link:`），插件实际运行在源码目录，那里解析不到 profile 的 `node_modules` ——
顶层静态 import 会 `ERR_MODULE_NOT_FOUND`，**把宿主 host 进程掀翻**
（实测：`Error: dsh desktop host exited with 1`）。

⇒ 本插件**零运行时依赖**，自带一个最小 schemastery 兼容对象
（`index.js` 的 `makeConfigSchema`），并附带 Standard Schema 兼容层。

## 工具输出必须是**无损 JSON**

宿主把 `JSON.parse(text)` 与原值深比较：

- `JSON.stringify(value, null, 2)`（带缩进）→ `value is not lossless JSON`
- 值里有 `undefined` → 该键被 stringify 静默丢弃 → round-trip 后键消失 → 同样被拒

⇒ 紧凑序列化 + 缺省值一律用 `null`（不是 `undefined`）。

## Web UI（Client 半段）的两个硬契约

- `package.json` 必须有 `exports["./client"]` + `files` 白名单含 `client.js` +
  `dsh.client` 段（`platform` / `immediately` / `inject`），缺一样宿主就不把
  Client 半段下发给 Web GUI；client 工厂返回值要 `inject: ['slots']`
- 面板挂 `plugins.bundle.config` 座位：宿主**按包名 key 派发**（`key` 必须与
  安装的包名一字不差），列表页则以 `view === 'summary'` 请求一行简介

## 账号面板路由：`webServer` 只能用**可选注入**

`/api/zcode-start-plan/*` 这些路由要挂到宿主的 `webServer` 服务上，而它是**可选**服务：

```js
// ✅ index.js：服务出现才回调，消失则回调里的 effect 自动撤销
ctx.inject(['webServer'], (webCtx) => assembled.registerManageRoutes(webCtx))
```

| 错误写法 | 症状 |
|---|---|
| `export const inject = [..., 'webServer']` | headless profile 无该服务 → **整个插件 fiber 挂起**，模型全没了 |
| 从 facade 探测 `ctx.webServer` | 宿主只挂**声明过的**服务 → 永远 `undefined` → 路由静默不注册，**面板永远 404** |

⚠ 宿主的 `/api` 是 **prefix 路由**且带认证：路由没注册时，请求会被认证层接走
（浏览器有 cookie 时返回 `not found` 404，无 cookie 时 401 `unauthorized`），
看起来像「端点不对」或「认证问题」。排障先看日志里有没有
`管理路由已注册：12 条（/api/zcode-start-plan/*）`；没有就是没挂上。

## 面板是浏览器 bundle

只能做**结构级**断言（`tests/client-panel.test.mjs`
用最小 `createElement` 桩真渲染组件树）；纯视觉问题（布局、配色）仍需人眼确认。
React hooks 有顺序约束：**所有 hooks 必须在任何早退之前调用** ——
0.5.0 曾把 `useCallback` 放在 `return null` 之后，两次渲染 hook 数不一致 →
React 抛 `Rendered fewer hooks than expected` → 整个面板白屏。

## 流截断与宿主块合同

翻译器在 EOF 时先关闭仍打开的块，再发出 `finish.reason.kind = error`。
宿主可以组装已收到的内容，工具执行必须以成功的 `tool-calls` 终态为前提。
缺少 `message_stop` 的流不会发送成功 usage 或 stop。完整 message 可以正常结束。
块关闭只满足 assembler 的形状要求，不能作为执行工具的授权。

## 多媒体设置与单次选择

运行时从 settings.json 读取 mediaMode，缺省 lossless。管理入口沿用回环检查，POST /media-mode 只接受 original、official、lossless、lossy、ask。GET /media-mode 提供当前偏好，POST /media-choice 保存或撤销当前草稿的具体选择。每个运行时至多 64 条，按 sessionId 分隔，按草稿 id 改选、撤销，同一会话按顺序消费，30 分钟失效。全局策略变化和插件卸载时清空。

## 多媒体请求投影

PlanClient 在选择账号和重试前统一转换新构造的请求副本，设置热生效。仅识别顶层 image 块，工具输出中的序列化文本不参与处理，外链不下载。原样仅校验协议与签名。默认无损，官方模式在单图处理后按 Data URL 编码大小合计 40 MiB，保护最新用户回合，按新到旧分配历史预算，不足时仅在副本中标明省略。Provider 将连续的用户消息作为一个回合，助手消息或工具回执划分回合边界。宿主附加的用户角色上下文不会遮挡同一回合的图片。新提交内联图片时消费已保存的选择，缺失即返回 MEDIA_CHOICE_REQUIRED，工具续轮按会话与附件摘要复用本次选择，最多保留 256 个摘要，未命中历史按原样处理。全局询问模式下，API 自动执行官方策略，不接受请求级策略覆盖。压缩结果不写回宿主。

客户端通过 conversation.input.right 的 order 9 插槽观察当前会话图片草稿。询问模式下使用 conversation.blocks 原生阻止发送，选择保存成功后释放自己的锁，其他插件的锁不被覆盖。选项有效期临近时重新要求选择。通过 shell.state 跟踪发送状态，区分手动删除和发送成功后的附件清理。
