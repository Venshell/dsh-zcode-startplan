# dsh-zcode-startplan

让 **DSH（DeepSeek Harness）** 用上 **ZCode 的免费 plan**（`zcode.z.ai` 赠送额度）。

- **多账号池**：自动选号（默认**快过期先用**）、账号级限流标记、余额与到期时间可视化
- **每账号一个模型栏位**：固定吃该账号额度；另有「统一选号」自动换号栏
- **模型目录跟随上游**（1.0.8，失败语义 1.0.9）：生效目录 = `client/configs` 目录 **∪** `billing/balances`
  权益模型 **∪** `draftModelMigration` 迁移提示。三者**不同步是常态**（GLM-5.4 先发权益、
  后进目录），只看目录会让「权益明明有、选择器里却没有」；权益接口挂掉时靠迁移提示兜底。
  **权益取不到不再等于权益为空**（1.0.9）：这种降级目录不覆盖已有缓存、只缓存 60 秒
  就重试，模型不会从选择器里「掉」到要重启才回来。
  版本闸门同时是**分模型**的（新模型可以要求更高的客户端版本，不满足时上游是
  `200 + code:0` 静默丢弃，不报错）
- **版本闸门自愈**（1.0.10）：内置版本下限抬到 `4.2.0`（全局与 GLM-5.4 分模型下限）；
  推理被静默丢弃时，强刷官方版本页取最新版，下限真的抬高了就同账号自动重试一次。
  正常调用不抓版本页、零额外开销；并发失败合并为一次抓取，强刷无果后冷却 60 秒
- **思考档位真的生效**（1.0.8）：用户选的档位映射为 `output_config.effort` 发给上游
  （此前从不发送，UI 显示已切档、实际按上游默认出词，**完全静默**）
- **双渠道登录**：`bigmodel`（智谱）/ `zai`（Z.AI），面板内直接发起设备授权
- **面板内领取赠送额度**：自动探测活动（marketing/touch）、一键领取、可选自动领取
- **本地 OpenAI 兼容端点**：Codex / Cline / Chatbox 等客户端直接用账号池额度；
  **分发 key** 可建多把、各自设 token 限额 / 钉定账号（0.9.4+，主 apiKey 已废除）。
  新签发 key 为 `sk-` + 48 位 hex（OpenAI 客户端普遍只认该前缀；旧 `zsp-` key 仍可用）；
  面板另有「开发：局域网」开关，重启后监听 `0.0.0.0` 供局域网访问（默认只绑 `127.0.0.1`，鉴权不变）
- 零运行时依赖

[![npm](https://img.shields.io/npm/v/dsh-zcode-startplan)](https://www.npmjs.com/package/dsh-zcode-startplan)
[![license](https://img.shields.io/npm/l/dsh-zcode-startplan)](./LICENSE)

## 安装

**宿主要求**：DSH desktop **`0.2.1-rc.3` ~ `0.2.2-rc.3`（已实测）**；`peerDependencies`
的 semver 范围覆盖到 `0.3.0` 之前的预发布版，更高版本原则上兼容——如遇 `0.3.0+`
行为变化请开 issue。兼容性自检：`npm run verify:compat`（免提取，校验 peer 区间）
或 `npm run check:compat`（需先手动解包宿主 asar 到 `.tmp-dsh-extract-full/`，
用宿主自带的 `evaluatePluginCompatibility` 逐版本校验）。

**插件页（最简单）**：DSH Web UI 插件页 → 安装 → 输入 `dsh-zcode-startplan`。

**npm**：`npm install -g dsh-zcode-startplan`，然后在 DSH 会话里
`plugin_manager install_bundle`，target = `$(npm root -g)\dsh-zcode-startplan`。

**源码**：clone 后把目录登记进 profile。`link:` 安装下**重启宿主**才加载新代码。

## 从 1.0.9 升级到 1.0.10

**装完必须重启 DSH**（运行中的宿主持有旧模块）。

上游把版本闸门抬到了至少 `4.2.0`：旧下限（全局 `3.19.0`、GLM-5.4 分模型
`4.0.0`）的推理请求会被上游以 `HTTP 200 + {"code":0}` 静默丢弃，界面表现为
「权益明明有、对话没有任何回复」，且不报额度错误（#22，感谢 Luckyre 的报告与
A/B 消融证据）。

1.0.10 两层一起修，升级后不需要任何额外操作：

1. **内置下限抬到 `4.2.0`**（全局与 GLM-5.4 分模型下限，吸收 #23）。官方首页
   抓不到时也默认正确，marketing/claim 路径同样受保护。
2. **失败时自愈**（#24）：推理被静默丢弃时，强刷官方版本页（绕过 24 小时缓存）
   取最新版；下限真的抬高了，就同账号自动重试本次调用一次，不用重发消息。
   抓不到版本或版本没抬高则不重试、维持原有报错；并发失败合并为一次抓取，
   强刷无果后冷却 60 秒再试。正常调用不抓版本页。

这样下次上游再抬闸门，长跑不重启的进程也能在第一次失败时自己跟上，
不必等改常量发版。

## 从 1.0.8 升级到 1.0.9

**装完必须重启 DSH**（运行中的宿主持有旧模块）。

这是一个**纯自愈**修复，升级后不需要任何额外操作：宿主启动时 `billing/balances`
抖一下，权益-only 的模型（GLM-5.4 这类目录里没有的）不会再从选择器里消失；
万一还是没取到，那一份目录只缓存 60 秒，之后自动重试，上游一恢复就补回来
——以前要重启宿主才会回来。

想看当前是不是「没取到权益」而不是「真的没额度」，看状态工具：

```json
{ "modelsEntitledOk": false }
```

`false` = 这次 `billing` 查询失败，生效目录里可能缺权益-only 模型（60 秒后自动重试）；
`true` = 权益取到了，目录是完整的；`null` = 压根没查（没有启用账号）。

## 从 1.0.7 升级到 1.0.8

**装完必须重启 DSH**（运行中的宿主持有旧模块，模型列表与档位都还是旧行为）。

升级后会看到两个变化：

1. **GLM-5.4 出现在模型选择器里，且支持图片**。此前它的元数据是保守猜测
   （`supportsImage: false`、只有三档），现在是实测值（有视觉、七档）。带图请求
   不再退化成占位文本。
2. **思考档位真的生效了**。此前选档对上游无效（插件从不发送该字段），
   表现为「切到 max 也没什么区别」；现在 `none`/`minimal` 会**关闭思考**，
   响应明显变快变短。如果你之前因为「切档没感觉」而一直用默认档，可以直接重试了。

> 1.0.7 及之前**没有任何版本**能把档位送到上游。提交 `c8f26c5` 的**消息**声称做了
> `output_config.effort` 映射，但该字段在全部历史里只出现在 `CHANGELOG.md` 的说明
> 文字中，代码里从未写过（`git log --all -S"output_config"` 只命中那个提交、
> 且逐文件核对后只有 CHANGELOG 命中）。所以这不是 1.0.7 引入的回归，是从实现起
> 就存在的缺口 —— 那句消息记录让后来的人以为已经修过了。

## 快速上手

### 多媒体处理

账号池面板的「多媒体处理方式」可设为原样、官方策略、无损压缩（默认）、有损压缩或每次询问。选择「每次询问」后，新出现的待处理多媒体会在聊天输入区显示本次选择框；该选择仅影响当前请求，支持取消，不会改写全局设置。

本地管理 API 由宿主挂载在 `/api/zcode-start-plan` 下：`POST /media-mode` 的 JSON 请求体为 `{ "mode": "original|official|lossless|lossy|ask" }`。`GET /media-pending` 返回当前待询问项，存在时形如 `{ "pending": { "id": "…", "count": 1, "bytes": 1234 } }`。提交本次选择用 `POST /media-choice`，请求体为 `{ "id": "…", "mode": "original|official|lossless|lossy|cancel" }`；`cancel` 只取消本次选择，不改变全局模式。

第三方客户端调用本地 `/v1/messages` 或 `/v1/chat/completions` 时，只有全局设置为「每次询问」且本次请求包含图片，才必须在请求体提供 `media_mode`，值为 `original`、`official`、`lossless` 或 `lossy` 之一。原样与压缩模式都不会下载外链。官方模式仅处理支持的图片，使用 2000px、3.75MiB、40MiB 的历史投影限制；原附件保持不变。`ask` 仅用于全局设置，不能作为请求体的 `media_mode` 值。

1. 面板「添加账号」→ 渠道 `bigmodel` / `zai` → 浏览器授权 → 自动入池
2. 模型选择器选 **「ZCode Start Plan」**（统一选号，快过期先用）或
   **「ZCode Start Plan · <昵称>」**（钉定单账号）
3. 领取赠送额度：面板「赠送额度」区展开即探测活动；领取要 captcha，
   **宿主需带调试端口启动**。面板在那句提示旁边就有可复制的命令：

   ```powershell
   & "D:\software\dsh\DeepSeek Harness.exe" --remote-debugging-port=9229
   ```

   - 路径是插件**探测到的绝对路径**（`D:\software\dsh` → `%LOCALAPPDATA%\Programs` →
     `%ProgramFiles%`），探不到才显示占位符让你补全；
   - 必须先**彻底退出** DSH：宿主是单实例的，旧实例还在时新进程只会聚焦旧窗口，
     `--remote-debugging-port` 不生效；
   - `&` 前缀不能省（否则 PowerShell 报「意外的标记 remote-debugging-port」）；
   - 端口被占就改数字，并同步设 `ZCODE_START_PLAN_CDP_PORT` 或 `config.captcha.debugPort`。

   > 调试端口**日常对话不需要**——captcha 按需触发，只有领取是硬性要求。

CLI：`node bin/cli.mjs login | list | status | models | probe | claim | captcha`。

会话里说「看一下 zcode start plan 的状态」触发 `zcode_start_plan_status` 工具。

## 模型列表（1.0.10）

模型选择器里那份列表 = **目录 ∪ 权益 ∪ 迁移提示**：

| 来源 | 端点 / 字段 | 说的是 |
|---|---|---|
| 目录 | `client/configs → builtinModels` | 「客户端**认识**哪些模型」，元数据最全 |
| 权益 | `billing/balances → show_name` | 「这个账号**实际能用**哪些模型」，可用性的真话 |
| 迁移提示 | `configs → draftModelMigration.targetModelId` | 官方「最新旗舰模型已上线」的迁移目标（只有 id） |
| 生效 | 三路合并，再按 `config.models` 过滤 | 宿主真正拿到的列表 |

三者**不同步是常态**：新模型先发权益、后进目录。2026-12-05 实测 GLM-5.4
在权益里（每个账号 1 亿）、也出现在迁移提示里，而 `builtinModels` 里只有 GLM-5.3 系
（换 `app_version` 3.19.0→5.0.0 内容一字不变）。1.0.6 及之前只按目录建列表，
于是「额度到手、选择器里永远没有」。

> **迁移提示这一路是 1.0.8 新加的兜底**：权益接口会失败（429 / 空壳 / 该账号还没
> 领到那份额度），那时只靠权益的话新模型会整个消失 —— 用户明明能对话却选不到。
> 权威序是 目录（完整元数据）→ 权益（余量）→ 提示（只有 id），目录一旦收录，
> 它下发的元数据自动压过插件内置值。
>
> ⚠ **迁移提示只兜住「官方正在推的那一个」**（`draftModelMigration.targetModelId`），
> 其余权益-only 模型它管不到。所以 1.0.9 另外补了两件事：权益没取到时用兜底表把
> 缺的 id 补回来，且这种降级目录**只缓存 60 秒**就重试 —— 不再等 10 分钟，也不用重启。

GLM-5.4 的元数据**没有端点可拉**：`GET /api/anthropic/v1/models`（bigmodel 与
z.ai 都有）虽然返回 `glm-5.4`，但只有 `id / display_name / created_at`，要 API Key，
且不含上下文 / max_tokens / vision / 档位。所以内置值全部来自实测：

| 字段 | 值 | 依据 |
|---|---|---|
| 视觉 | 有 | 图「7」→答 7、图「3」→答 3；不带图问同一问题时它说看不到图 |
| 思考档位 | 七档（none…max） | 七档逐一出流；`none`/`minimal` 关思考，`high` 以上才有 thinking |
| 最大输出 | 128000 | 服务端硬上限 131072（`max_tokens=200000` → `1210`） |
| 上下文 | 1M | 破坏缓存后二分：966238 tokens 通过，再往上 `1261 prompt is too long` |
| 版本下限 | `4.2.0` | ≤4.0.0 静默丢弃，4.2.0 出流（2026-12-12 重新消融，#22） |

诊断「为什么选择器里没有某个模型」：

```powershell
node bin/cli.mjs models      # 四段并排：目录 / 权益 / 迁移提示 / 生效
```

**先看「权益」那一行**（1.0.9）：如果它标着 `⚠ 本次没取到`，说明是 `billing` 查询失败
（临时故障，插件会自动重试），**不是**这个账号真的没有额度 —— 这时「权益 0 个」
不能当成结论。状态工具里的 `modelsEntitledOk` 字段说的是同一件事。

`config.models` 两种形态：

- **`auto`（默认）**：跟随上游全集，新模型自动出现 —— 建议保持；
- **字符串数组**：白名单，与生效目录求交集（交集为空回退全量）。想**藏掉**
  某些模型时才用；写死数组等于把下一个新模型永久挡在外面。

> ⚠ **版本闸门是分模型的。** 客户端版本不足以让新模型出流时，上游返回
> `HTTP 200 + {"code":0}` 空体（**静默丢弃**，不报错、不报额度），看起来就像
> 「没有回复」。GLM-5.4 要求 ≥ `4.2.0`，≤4.0.0 下必被丢弃；插件内置下限
> （全局与分模型，均为 `4.2.0`）并在推理请求里按模型抬版本。1.0.10 起，
> 静默丢弃还会触发一次官方版本页强刷：下限抬高就同账号自动重试一次。
> 遇到「权益明明有、对话总是空」，先跑 `node bin/cli.mjs probe` 看当前下限。

> ⚠ **思考档位真的会生效了（1.0.8）。** 此前插件从不把宿主透传的
> `reasoningEffort` 写进请求体：UI 显示已切档、上游按默认档位出词，**完全静默**。
> 现在映射为 `output_config.effort`（形态取自上游目录自己下发的
> `reasoning.levels[key].anthropic.set` 模板）。两个兼容出口也做了对称逆映射
> （Anthropic 端点读 `output_config.effort`，OpenAI 端点读 `reasoning_effort`）。


## 配置（`cordis.patch.yml`）

```yaml
- insert:
    - id: zcode-start-plan
      name: dsh-zcode-startplan
      config:
        provider: zcode-start-plan      # DSH 路由名，不能重名
        models: auto                    # auto = 跟随上游（目录 ∪ 权益 ∪ 迁移提示）；数组 = 白名单
        accountProviders: true          # 每账号一个模型栏位
        selectionOrder: expiry          # expiry（快过期先用）| manual（置顶优先）
        modelCacheMs: 600000            # 目录缓存（完整结果的寿命；权益没取到时强制降到 60 秒）
        channel: bigmodel               # 登录渠道默认值
        captcha: { mode: cdp, debugPort: 9229, origin: 'https://zcode.z.ai/' }
        openaiGateway: { enabled: false, port: 17900, lan: false }
        endpoint: { enabled: false, port: 17899 }
        autoClaim: { enabled: false, intervalMs: 1800000 }
```

## 文档

| 文档 | 内容 |
|---|---|
| [CHANGELOG.md](CHANGELOG.md) | 每个版本修了什么、**每条约束「为什么不能改回去」** |
| [CONTRIBUTORS.md](CONTRIBUTORS.md) | issue 与 PR 贡献者致谢 |
| [docs/host-contract.md](docs/host-contract.md) | DSH 宿主契约：inject、适配器三处直接调用、`BlockAssembler` chunk 形状、schemastery、无损 JSON、`webServer` 可选注入——每条都会让插件「看起来加载了、其实不工作」 |
| [docs/upstream-protocol.md](docs/upstream-protocol.md) | 上游协议硬约束：3012 准入（身份块须为当前官方原文）、错误码语义、200 包业务错误与静默确认、活动发现与推理版本门控、18 个转发头对齐、领取纪律 |
| [docs/local-endpoints.md](docs/local-endpoints.md) | 本地 OpenAI / Anthropic 端点：配置、局域网监听开关、分发 key 鉴权（0.9.5 起唯一鉴权路径，`sk-` 格式）、OpenAI 协议陷阱（null 分片、孤儿 tool 配对、流式 finish 门禁、模型列表字段兼容） |
| [docs/channels.md](docs/channels.md) | 双通道架构：免费 / coding-plan，换 key 三步、3012 风控与自动切换（分支 `feature/coding-plan-channel`） |

## 参考项目支持

| 项目 | 采纳了什么 |
|---|---|
| [bonus-plan-4-open-zcode](https://gitee.com/iJetLi/bonus-plan-4-open-zcode) | 协议事实的原始出处：端点、错误码语义、captcha 时序、身份块是 3012 判据 |
| [zai-org/ZCode](https://github.com/zai-org/ZCode) | 身份块的 Apache-2.0 出处（`identity.ts`）。现行准入原文以 `lib/anthropic-body.js` 为准，见协议文档 |
| [deepseek-harness-codearts](https://gitee.com/iJetLi/deepseek-harness-codearts) | **官方端点与风控对策**：版本门控、双来源活动发现、coding-plan 通道（biz API 换 key）、18 个转发头对齐官方抓包、OpenAI 网关的协议陷阱清单 |

## 贡献者

感谢所有报告问题、提供证据和提交改进的人，名单见 [CONTRIBUTORS.md](CONTRIBUTORS.md)。

## 许可

GPL-3.0-or-later，见 [LICENSE](LICENSE)。上游服务条款与账号策略以服务提供方为准。
### 本地端点令牌持久化

启用本地端点时，默认从数据目录的 `endpoint-token.txt` 读取令牌，首次启动时生成并保存。设置 `ZCODE_START_PLAN_TOKEN` 可显式提供令牌。文件无法读取、内容无效或令牌无法保存时，端点启动会报告错误。请检查数据目录权限或配置环境变量，避免重启后令牌意外变化。
