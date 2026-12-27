/**
 * Client 模块：官方插件详情页（Plugin Manager → ZCode Start Plan）里的
 * 「账号池管理」面板。
 *
 * ## 挂载点（照抄 dsh-workbuddy-connect 的实证写法）
 *
 * `plugins.bundle.config` 是官方插件页按**包名 key 派发**的配置区块座位，
 * 渲染在详情页「包含的组件」列表上方；宿主只在本包的详情页派发
 * `key === 'dsh-zcode-startplan'` 的条目，列表页则以 `view === 'summary'`
 * 请求一行简介。组件无需自己做 subject 过滤。
 *
 * ## 数据通道
 *
 * 面板与 Host 之间走同源 fetch：宿主 webserver 上的
 * `/api/zcode-start-plan/*` 路由（`lib/manage-routes.js`，仅 loopback）。
 * 凭据永不外发 —— Host 侧已做脱敏；设备授权的 secret 也留在 Host。
 *
 * ## 实现约束（与宿主一致）
 *
 * - React 来自浏览器模块表（`require('react')`），不自带、不走 CDN；
 * - 样式用宿主主题 token（`--dsw-alias-*`），以组件局部 `<style>` 注入，
 *   卸载即移除；
 * - 工厂无副作用；slot 注册在 `ctx.slots.inject(ownerKey, cb)` 里完成，
 *   宿主负责其生命周期。
 */
window.__ModuleLoader__.load({
  id: 'dsh-zcode-startplan',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const { useCallback, useEffect, useRef, useState } = React
    /**
     * 徽标用量弹窗要挂到 `document.body`（composer 卡片带层叠上下文，留在里面会被
     * 后续渲染的消息层盖住）。同 profile 的 dsh-doubao-dock / dsh-promptslot 都直接
     * `require('react-dom')`；这里多包一层 try：沙箱没提供该模块时弹窗降级为
     * 卡片内渲染，功能不断。
     */
    let createPortal = null
    try {
      createPortal = require('react-dom')?.createPortal ?? null
    } catch (error) {
      createPortal = null
    }
    /** React 18 才有；宿主版本都满足，但缺失时降级成普通 useState 快照。 */
    const useSyncExternalStore = React.useSyncExternalStore
      ?? ((subscribe, getSnapshot) => {
        const [value, setValue] = useState(getSnapshot)
        useEffect(() => subscribe(() => setValue(getSnapshot())), [subscribe, getSnapshot])
        return value
      })

    const SLOT = 'plugins.bundle.config'
    /** 宿主按包名派发此座位（workbuddy 实证：key 必须与安装的包名一字不差）。 */
    const BUNDLE_KEY = 'dsh-zcode-startplan'
    /**
     * 模型栏旁「当前使用账号」的座位（1.0.0）。
     *
     * ⚠ **必须是 `conversation.input.right`**：它是 composer 注册表里**已声明**的
     * `{ kind: 'list', scope: 'session' }` 槽，且在 `standardControls` 这一行里
     * 就渲染在模型座**正前方** ——
     *   `renderSlot("conversation.input.right", {}), renderSlot("conversation.input.model", …)`
     * 视觉上就是「模型列表旁边」。workbuddy 的积分徽标用的也是这个座位。
     *
     * 反例（0.9.9 曾误用，导致整个面板白掉）：模型座的 `.label` 子座位只被
     * model-selection 包 `renderSlot()` 调用，**没有任何包声明它** ——
     * 向未声明的槽注册会让整个 client bundle 的 `apply` 抛错，连带把配置页带走。
     */
    const ROUTE_SLOT = 'conversation.input.right'
    /**
     * 本插件拥有的 provider id 前缀。账号栏位是 `<provider>-acct-<账号id>`，
     * 统一栏位就是 `<provider>` —— 都以它为前缀，故用 startsWith 判定。
     */
    const PROVIDER_PREFIX = 'zcode-start-plan'
    /** 轮询间隔：路由是进程内状态，没有推送通道（对齐 workbuddy 的 60s 节奏，路由变化快所以更密）。 */
    const ROUTING_POLL_MS = 2000
    const MEDIA_MODES = ['original', 'official', 'lossless', 'lossy', 'ask']
    const MEDIA_MODE_KEYS = {
      original: 'mediaOriginal', official: 'mediaOfficial', lossless: 'mediaLossless', lossy: 'mediaLossy', ask: 'mediaAsk',
    }
    let mediaTranslate = () => undefined
    const mediaLabel = (key) => mediaTranslate(key) || ({
      mediaMode: '多媒体处理方式', mediaOriginal: '原样', mediaOfficial: '官方策略',
      mediaLossless: '无损压缩', mediaLossy: '有损压缩', mediaAsk: '每次询问', mediaChoose: '选择图片处理', mediaRetry: '选择失败，请重试',
    })[key] || key
    const API = '/api/zcode-start-plan'
    const CONFIRM_RESET_MS = 3000

    /** 降级时返回的空 disposer（slot 运行时总是期望拿到一个）。 */
    const NOOP_DISPOSER = () => {}

    /**
     * 跑一个 browser-side 贡献，失败降级成一条 console.error（workbuddy 同款）。
     *
     * ⚠ 这是 0.9.9 事故的正面防御：任何一次 `slots.register` 抛错都会顺着
     * `apply` 冒泡进 DSH loader，把**整个** client bundle 的 apply 打断 ——
     * 配置页随之白掉。逐个贡献包一层，坏一个不影响其余的。
     */
    function guardContribution(label, run) {
      try {
        return run()
      } catch (error) {
        console.error(
          `[dsh-zcode-startplan] client contribution failed (${label}):`,
          error,
        )
        return undefined
      }
    }

    const CSS = `
      .zsp-btn{font:inherit;cursor:pointer;border:1px solid var(--dsw-alias-border-l3);border-radius:var(--dsw-radius-sm,6px);color:var(--dsw-alias-label-primary);background:transparent;padding:3px 10px;font-size:12px;line-height:18px;flex:none}
      .zsp-panel{display:flex;flex-direction:column;gap:10px;width:100%;min-width:0;color:var(--dsw-alias-label-primary);font-size:12.5px;line-height:18px}
      .zsp-head{display:flex;flex-wrap:wrap;align-items:center;gap:8px}
      .zsp-title{margin:0;font-size:13px;font-weight:600;line-height:20px}
      .zsp-muted{color:var(--dsw-alias-label-tertiary);font-size:12px;word-break:break-word;min-width:0}
      .zsp-spacer{flex:1}
      .zsp-media-mode{justify-content:space-between;flex-wrap:wrap}.zsp-media-mode select{font:inherit;color:var(--dsw-alias-label-primary);background:var(--dsw-alias-bg-base);border:1px solid var(--dsw-alias-border-l3);border-radius:var(--dsw-radius-sm,6px);padding:4px 8px}
      .zsp-btn:hover:enabled{background:var(--dsw-alias-interactive-bg-hover)}
      .zsp-btn:disabled{cursor:default;opacity:.55}
      .zsp-btn:focus-visible{outline:var(--dsw-focus-ring-width,2px) solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary));outline-offset:2px}
      .zsp-btn[data-danger=true]{color:var(--dsw-alias-label-danger)}
      .zsp-error{color:var(--dsw-alias-label-danger);margin:0;font-size:12px;word-break:break-word}
      .zsp-ok{color:var(--dsw-alias-state-success-primary);font-size:12px;word-break:break-word;margin:0}
      .zsp-card{display:flex;flex-direction:column;gap:6px;border:1px solid var(--dsw-alias-border-l1);background:var(--dsw-alias-bg-layer-1);border-radius:8px;padding:10px 12px;min-width:0}
      .zsp-card[data-hidden=true]{opacity:.62}
      .zsp-group{display:flex;flex-direction:column;gap:8px;border:1px solid var(--dsw-alias-border-l1);border-radius:8px;padding:10px 12px;min-width:0}
      .zsp-row{display:flex;flex-wrap:wrap;align-items:center;gap:8px;min-width:0}
      .zsp-dot{width:7px;height:7px;border-radius:50%;background:var(--dsw-alias-label-tertiary);flex:none}
      .zsp-dot[data-on=true]{background:var(--dsw-alias-state-success-primary)}
      .zsp-name{font-weight:600}
      .zsp-name-edit{font:inherit;font-weight:600;color:inherit;background:transparent;border:0;padding:0;cursor:text;text-align:left}
      .zsp-name-edit:hover:enabled{text-decoration:underline dotted var(--dsw-alias-label-tertiary)}
      .zsp-name-edit:focus-visible{outline:var(--dsw-focus-ring-width,2px) solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary));outline-offset:2px}
      .zsp-name-input{font:inherit;font-weight:600;color:var(--dsw-alias-label-primary);background:var(--dsw-alias-bg-layer-2);border:1px solid var(--dsw-alias-state-business-primary);border-radius:4px;padding:1px 6px;width:180px;max-width:100%}
      .zsp-name-input:focus-visible{outline:none}
      .zsp-chip{display:inline-flex;align-items:center;gap:4px;border:1px solid var(--dsw-alias-border-l1);border-radius:999px;padding:1px 8px;font-size:11px;line-height:16px;color:var(--dsw-alias-label-secondary)}
      /* 探测到的 plan_id：只读展示（没有手输路径，见 ClaimSection 渲染处注释）。 */
      .zsp-plan-id{font-family:var(--dsw-font-mono,ui-monospace,monospace);font-size:11px;line-height:16px;color:var(--dsw-alias-label-secondary);background:var(--dsw-alias-bg-layer-2);border-radius:4px;padding:1px 6px;user-select:all}
      /* 重启指引块：说明 + 可复制的启动命令。 */
      .zsp-restart-guide{display:flex;flex-direction:column;gap:4px;min-width:0}
      .zsp-restart-guide .zsp-plan-id{font-size:12px;line-height:20px;align-self:flex-start;max-width:100%;white-space:pre-wrap;word-break:break-all}
      .zsp-chip[data-limited=true]{color:var(--dsw-alias-label-danger);border-color:var(--dsw-alias-label-danger)}
      /* 风控痕迹（1.0.2）：橙黄提示，与「额度用尽」的红色刻意区分 —— 风控不是没额度。 */
      .zsp-chip[data-risk=true]{color:var(--dsw-alias-label-warning,#b8860b);border-color:var(--dsw-alias-label-warning,#b8860b);cursor:pointer;background:transparent;font:inherit;font-size:11px;line-height:16px}
      .zsp-chip[data-risk=true]:hover{background:var(--dsw-alias-fill-secondary,rgba(127,127,127,.18))}
      .zsp-chip[data-risk=true]:focus-visible{outline:var(--dsw-focus-ring-width,2px) solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary));outline-offset:1px}
      .zsp-chip[data-risk=true]:disabled{cursor:default;opacity:.55}
      .zsp-chip-x{display:inline-flex;align-items:center;justify-content:center;width:14px;height:14px;margin:0 -3px 0 0;padding:0;border:0;border-radius:999px;background:transparent;color:inherit;font-size:11px;line-height:1;cursor:pointer}
      .zsp-chip-x:hover{background:var(--dsw-alias-fill-secondary,rgba(127,127,127,.18))}
      .zsp-chip-x:focus-visible{outline:var(--dsw-focus-ring-width,2px) solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary));outline-offset:1px}
      .zsp-chip-x:disabled{cursor:default;opacity:.5}
      .zsp-bar{height:6px;border-radius:3px;background:var(--dsw-alias-bg-layer-2);overflow:hidden;width:100%}
      .zsp-bar>span{display:block;height:100%;background:var(--dsw-alias-state-business-primary)}
      /**
       * 未生效额度：同一条进度条，但**用条纹 + 半透明**区分「还没到点的钱」，
       * 避免与已生效的满格条混淆（满格实色 = 现在就能用）。
       */
      .zsp-meter{display:flex;flex-direction:column;gap:4px;min-width:0}
      .zsp-meter-caption{margin:0}
      /**
       * 只给用量弹窗的两行说明用（QuotaMeter 传 splitCaption 时才挂这个 class）。
       * 弹窗宽度 = max-content（按内容一行排完），说明文字能不能排成一行，取决于浏览器
       * 认为「最小能在哪断」：.zsp-muted 自带的 word-break:break-word 允许在**任意位置**
       * 硬断字（中文之间、数字之间、「GLM-」「5.4」之间都算），max-content 就按这个很小的
       * 最小宽度去算，面板被压窄，文字真的折成「GLM-」/「5.4」（1.0.14 实机截图）。
       * 这里改回 normal：只在自然断点（空格、·、CJK 字间）折行，max-content 自然等于整行宽度。
       * ⚠ 故意不用 white-space:nowrap：它是「死也不折」，视口比一行还窄时（手机浏览器）
       * 文字会溢出弹窗（headless 实测 200px 上限下 overflowX=true）。normal 在空间不够时
       * 会干净地折行而不溢出（实测：两行各 36px 高、无溢出、GLM-5.4 保持完整）。
       * 设置页卡片是定宽的，长内容在那里折行是合理的 —— 所以不碰共用的 .zsp-meter-caption。
       */
      .zsp-meter-caption-split{word-break:normal;min-width:0}
      .zsp-bar[data-pending=true]{background:repeating-linear-gradient(45deg,var(--dsw-alias-bg-layer-2) 0 4px,var(--dsw-alias-border-l1) 4px 8px)}
      .zsp-bar[data-pending=true]>span{background:var(--dsw-alias-state-business-primary);opacity:.45}
      .zsp-actions{display:flex;flex-wrap:wrap;gap:6px;margin-top:2px}
      .zsp-add{display:flex;flex-direction:column;gap:8px;border:1px dashed var(--dsw-alias-border-l2);border-radius:8px;padding:10px 12px;min-width:0}
      .zsp-link{color:var(--dsw-alias-state-business-primary);word-break:break-all}
      .zsp-select{position:relative;display:inline-flex;min-width:0}
      .zsp-select-trigger{display:inline-flex;align-items:center;gap:8px;font:inherit;cursor:pointer;border:1px solid var(--dsw-alias-border-l3);border-radius:var(--dsw-radius-sm,6px);color:var(--dsw-alias-label-primary);background:var(--dsw-alias-bg-layer-1);padding:4px 10px;font-size:12px;line-height:18px;min-width:0}
      .zsp-select-trigger:hover{background:var(--dsw-alias-interactive-bg-hover)}
      .zsp-select-trigger:focus-visible{outline:var(--dsw-focus-ring-width,2px) solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary));outline-offset:2px}
      .zsp-select-trigger[aria-expanded=true]{border-color:var(--dsw-alias-state-business-primary)}
      .zsp-select-label{font-weight:600;white-space:nowrap}
      .zsp-select-desc{color:var(--dsw-alias-label-tertiary);font-size:11px;white-space:nowrap}
      .zsp-caret{flex:none;width:0;height:0;border-left:4px solid transparent;border-right:4px solid transparent;border-top:5px solid var(--dsw-alias-label-tertiary);transition:transform .15s ease}
      .zsp-select-trigger[aria-expanded=true] .zsp-caret{transform:rotate(180deg)}
      .zsp-select-menu{position:absolute;top:calc(100% + 4px);left:0;z-index:30;display:flex;flex-direction:column;gap:2px;min-width:100%;max-height:260px;overflow:auto;padding:4px;border:1px solid var(--dsw-alias-border-l2);border-radius:8px;background:var(--dsw-alias-bg-layer-2);box-shadow:0 8px 24px rgb(0 0 0 / 18%);animation:zsp-pop .14s ease}
      @keyframes zsp-pop{from{opacity:0;transform:translateY(-3px)}to{opacity:1;transform:none}}
      .zsp-option{display:flex;align-items:center;gap:8px;padding:6px 8px;border-radius:6px;cursor:pointer;color:var(--dsw-alias-label-primary);font-size:12px;line-height:18px;border:0;background:transparent;text-align:left;width:100%}
      .zsp-option:hover,.zsp-option[data-active=true]{background:var(--dsw-alias-interactive-bg-hover)}
      .zsp-option[aria-selected=true]{background:var(--dsw-alias-interactive-bg-selected,var(--dsw-alias-interactive-bg-hover))}
      .zsp-option-check{flex:none;color:var(--dsw-alias-state-business-primary);font-size:12px;visibility:hidden}
      .zsp-option[aria-selected=true] .zsp-option-check{visibility:visible}
      .zsp-option-text{display:flex;flex-direction:column;min-width:0}
      .zsp-badge{flex:none;display:inline-flex;align-items:center;justify-content:center;width:18px;height:18px;border-radius:5px;font-size:10px;font-weight:700;color:var(--dsw-alias-label-primary);background:var(--dsw-alias-interactive-bg-hover)}
      .zsp-toggle-row{margin-left:auto;display:inline-flex;align-items:center;gap:6px;flex:none;color:var(--dsw-alias-label-tertiary);font-size:11px}
      /**
       * 三颗开关同列（不贴边）：卡片开关留在卡片内的自然位置（距卡片边框
       * 12px，缩进 1+12+1+12=26px）；统一行比卡片少一层卡片边框+内边距
       * （13px），补 13px 内边距对齐到同一条竖线。
       */
      .zsp-unified{padding-right:13px}
      /* ── API Keys 管理区（0.9.8 重构）────────────────────────────── */
      .zsp-btn[data-primary=true]{background:var(--dsw-alias-state-business-primary);border-color:var(--dsw-alias-state-business-primary);color:#fff}
      .zsp-btn[data-primary=true]:hover:enabled{opacity:.88}
      /* 武装中的删除按钮：实底危险色，让「再点一次才删」的态势一眼可见。 */
      .zsp-btn[data-confirm=true]{background:var(--dsw-alias-label-danger);border-color:var(--dsw-alias-label-danger);color:#fff}
      /* 分段选择（限额预设）选中态：描边 + 主色文字，不抢实底按钮的权重。 */
      .zsp-btn[data-selected=true]{border-color:var(--dsw-alias-state-business-primary);color:var(--dsw-alias-state-business-primary)}
      .zsp-keycard{display:flex;flex-direction:column;gap:8px;border:1px solid var(--dsw-alias-border-l1);background:var(--dsw-alias-bg-layer-1);border-radius:8px;padding:10px 12px;min-width:0}
      .zsp-keycard[data-disabled=true]{opacity:.62}
      .zsp-keyhead{display:flex;flex-wrap:wrap;align-items:center;gap:8px;min-width:0}
      .zsp-keydate{color:var(--dsw-alias-label-tertiary);font-size:11px;flex:none}
      .zsp-meter-block{display:flex;flex-direction:column;gap:3px;min-width:0}
      /* 用量 ≥90%：进度条转危险色 —— 「快用完」要在扫一眼就看到。 */
      .zsp-bar[data-hot=true]>span{background:var(--dsw-alias-label-danger)}
      /* 新 key 明文 token 的强调卡：成功色描边，明文等宽可全选。 */
      .zsp-token-card{display:flex;flex-direction:column;gap:6px;border:1px solid var(--dsw-alias-state-success-primary);border-radius:8px;background:var(--dsw-alias-bg-layer-1);padding:10px 12px;min-width:0}
      .zsp-token-value{font-family:var(--dsw-font-mono,ui-monospace,monospace);font-size:12px;line-height:18px;user-select:all;word-break:break-all;background:var(--dsw-alias-bg-layer-2);border-radius:4px;padding:3px 8px}
      .zsp-empty{display:flex;flex-direction:column;gap:8px;align-items:flex-start;border:1px dashed var(--dsw-alias-border-l2);border-radius:8px;padding:14px 12px}
      .zsp-quotafield{display:flex;flex-wrap:wrap;gap:6px;align-items:center;min-width:0}
      .zsp-quota-input{font:inherit;color:var(--dsw-alias-label-primary);background:var(--dsw-alias-bg-layer-2);border:1px solid var(--dsw-alias-border-l2);border-radius:6px;padding:2px 8px;width:130px}
      .zsp-quota-input:focus-visible{outline:none;border-color:var(--dsw-alias-state-business-primary)}
      .zsp-count{display:inline-flex;align-items:center;border:1px solid var(--dsw-alias-border-l1);border-radius:999px;padding:0 8px;font-size:11px;line-height:16px;color:var(--dsw-alias-label-tertiary);flex:none}
      .zsp-toggle{position:relative;display:inline-block;flex:none;width:30px;height:17px;margin-left:auto}
      .zsp-toggle input{position:absolute;opacity:0;width:100%;height:100%;margin:0;cursor:pointer}
      .zsp-toggle-track{position:absolute;inset:0;border-radius:999px;background:var(--dsw-alias-bg-layer-2);border:1px solid var(--dsw-alias-border-l2);transition:background .15s ease,border-color .15s ease;pointer-events:none}
      .zsp-toggle-track::after{content:'';position:absolute;top:1px;left:1px;width:13px;height:13px;border-radius:50%;background:var(--dsw-alias-label-primary);transition:transform .15s ease}
      .zsp-toggle input:checked + .zsp-toggle-track{background:var(--dsw-alias-state-business-primary);border-color:var(--dsw-alias-state-business-primary)}
      .zsp-toggle input:checked + .zsp-toggle-track::after{transform:translateX(13px);background:#fff}
      .zsp-toggle input:focus-visible + .zsp-toggle-track{outline:var(--dsw-focus-ring-width,2px) solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary));outline-offset:2px}
      .zsp-toggle input:disabled{cursor:default}
      .zsp-toggle input:disabled + .zsp-toggle-track{opacity:.5}
      /**
       * 模型栏旁的「当前使用账号」：样式**内联写在组件里**（照 workbuddy），
       * 这里只留一条 hover 反馈 —— 面板 CSS 与 composer 是两套上下文，
       * 内联样式不会因为 <style> 注入时机而闪一下默认外观。
       */
      .zsp-route:hover{color:var(--dsw-alias-label-primary)}
      .zsp-route[data-state="exhausted"]{color:var(--dsw-alias-label-danger,#d9534f)}
      .zsp-route[data-state="exhausted"]:hover{color:var(--dsw-alias-label-danger,#d9534f)}
      /* 风控痕迹：橙黄而不是红 —— 账号没坏、也不是没额度，只是被上游拦过一次。 */
      .zsp-route[data-state="risk"]{color:var(--dsw-alias-label-warning,#b8860b)}
      .zsp-route[data-state="risk"]:hover{color:var(--dsw-alias-label-warning,#b8860b)}
      .zsp-route:focus-visible{outline:var(--dsw-focus-ring-width,2px) solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary));outline-offset:2px}
      @media (max-width: 520px){
        .zsp-head{gap:6px}
        .zsp-title{font-size:12.5px}
        .zsp-card{padding:8px 10px}
        .zsp-add{padding:8px 10px}
        .zsp-actions{gap:4px}
      }
    `

    /** 同源 API 调用；非 2xx 抛出服务端给的可读 error。 */
    async function api(path, body, signal) {
      const init =
        body === undefined
          ? {}
          : { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }
      if (signal) init.signal = signal
      const response = await fetch(API + path, init)
      const data = await response.json().catch(() => ({}))
      if (!response.ok) {
        throw new Error(typeof data?.error === 'string' ? data.error : `HTTP ${response.status}`)
      }
      return data
    }

    /**
     * 开关（iOS 风格）：「模型列表里显示这一栏」的每栏右侧开关。
     * checked = 显示；原生 checkbox 保证可访问性（键盘/读屏）。
     * `label` 覆盖 aria-label（自动领取拨盘用它，不然读屏会念成「模型列表」）。
     */
    function Toggle(props) {
      const { checked, disabled, onChange, label } = props
      return h(
        'label',
        { className: 'zsp-toggle' },
        h('input', {
          type: 'checkbox',
          checked: checked === true,
          disabled,
          'aria-label': label ?? '在模型列表中显示这一栏',
          onChange: (event) => onChange(event.target.checked),
        }),
        h('span', { className: 'zsp-toggle-track', 'aria-hidden': 'true' }),
      )
    }

    /** 渠道显示名：直接用官方 provider id（zai / bigmodel），不做本地化称呼。 */
    function channelLabel(channel) {
      if (channel === 'zai') return 'zai'
      if (channel === 'bigmodel') return 'bigmodel'
      return channel === null || channel === undefined ? 'bigmodel' : String(channel)
    }

    function formatReset(resetAt) {
      const ms = Number(resetAt)
      if (!Number.isFinite(ms) || ms <= 0) return ''
      return new Date(ms).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
    }

    /**
     * 未生效额度的到点时间：跨天要带日期（「明天 23:00」看不出来是哪天），
     * 今天内只显示时刻，与限额 chips 的风格一致。
     *
     * `hourCycle: 'h23'`：不写的话跟随系统区域，en-US 会把 23 点显示成 `11:00 PM`。
     */
    function formatEffective(effectiveAt) {
      const ms = Number(effectiveAt)
      if (!Number.isFinite(ms) || ms <= 0) return ''
      const date = new Date(ms)
      const today = new Date()
      const sameDay =
        date.getFullYear() === today.getFullYear() &&
        date.getMonth() === today.getMonth() &&
        date.getDate() === today.getDate()
      const time = { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }
      return sameDay
        ? date.toLocaleTimeString([], time)
        : date.toLocaleString([], { month: 'numeric', day: 'numeric', ...time })
    }

    /**
     * 自动领取拨盘上的记录数。
     * 终态（0/1003/1005）才是「不会重复领」；1004 只是冷却，到期还要再试。
     * 旧宿主只给 `seenCount` 时维持原来的一句。
     */
    function autoClaimSeenNote(autoClaim) {
      const seen = autoClaim?.seenCount
      if (!Number.isFinite(seen) || seen <= 0) return ''
      const cooling = autoClaim?.cooldownCount
      if (Number.isFinite(cooling) && cooling > 0) {
        const stuck = seen - cooling
        if (stuck > 0) return `（已记录 ${stuck} 个不再重试，${cooling} 个冷却中到期再试）`
        return `（${cooling} 个冷却中，到期再试）`
      }
      return `（已记录 ${seen} 个，不会重复领）`
    }

    /** 未生效额度的可读文案：`GLM-5.3-Flash 3亿 tokens` 之类。 */
    function formatPendingUnits(pending) {
      const units = Number(pending?.grantUnits)
      if (!Number.isFinite(units) || units <= 0) return ''
      if (units >= 100_000_000) return `${(units / 100_000_000).toFixed(units % 100_000_000 === 0 ? 0 : 1)}亿`
      if (units >= 10_000) return `${Math.round(units / 10_000)}万`
      return String(units)
    }

    /** token 数值的紧凑显示（总额度行用）：3.9亿 / 500万 / 8400。 */
    function formatTokens(units) {
      const n = Number(units)
      if (!Number.isFinite(n)) return '0'
      if (n >= 100_000_000) return `${(n / 100_000_000).toFixed(n % 100_000_000 === 0 ? 0 : 2)}亿`
      if (n >= 10_000) return `${Math.round(n / 10_000)}万`
      return String(Math.round(n))
    }

    /**
     * 还多久到期，如「3 小时后」「12 分钟后」「2 天后」「已过期」。
     *
     * 为什么还要给相对时长：额度按自然日结算，看到的永远是「今天 23:59」这种
     * 绝对时间，用户得心算「那还剩多久」。两者并排给，判断成本最低。
     */
    function formatRemaining(expiresAt, now = Date.now()) {
      const ms = Number(expiresAt)
      if (!Number.isFinite(ms) || ms <= 0) return ''
      const diff = ms - now
      if (diff <= 0) return '已过期'
      const minutes = Math.floor(diff / 60_000)
      if (minutes < 1) return '不到 1 分钟'
      if (minutes < 60) return `${minutes} 分钟后`
      const hours = Math.floor(minutes / 60)
      if (hours < 24) {
        const restMinutes = minutes % 60
        return restMinutes === 0 ? `${hours} 小时后` : `${hours} 小时 ${restMinutes} 分后`
      }
      const days = Math.floor(hours / 24)
      const restHours = hours % 24
      return restHours === 0 ? `${days} 天后` : `${days} 天 ${restHours} 小时后`
    }

    /**
     * 一条额度进度条（已生效 / 未生效共用同一形状）。
     *
     * 为什么共用一个组件：两种额度对用户是**同一件事的两种时态**——
     * 已生效的现在就能用，未生效的到点就能用。形状一致，差别只在
     * 条纹（`data-pending`）与底部那句提示。
     *
     * `remaining`/`total` 缺失时（未生效的只有 `grantUnits`）按满格画：
     * 尚未启用的额度必然是 100% 剩余。
     *
     * `splitCaption`（可选，默认 `false`）：把底部那句在「到期」之前拆成两行。
     * **文案不变**，只改排版 —— 文案的每个片段仍只有这一处定义，设置页与弹窗不会漂移。
     * 不传 = 设置页账号卡片的原样（一句话）。只有徽标用量弹窗传 `true`（1.0.14 实机反馈）。
     */
    function QuotaMeter(props) {
      const { remaining, total, planName, pending, effectiveAt, expiresAt, splitCaption } = props
      const percent = pending === true
        ? 100
        : typeof total === 'number' && total > 0 && typeof remaining === 'number'
          ? Math.max(0, Math.min(100, Math.round((remaining / total) * 100)))
          : 0
      /**
       * 底部一句话：已生效 = 剩余 + 计划名 + 到期；未生效 = 何时启用 + 何时作废。
       * 到期信息缺失（上游没给 / 已用光）时整段不出现，不留「undefined」。
       */
      const effectiveLabel = effectiveAt ? `${formatEffective(effectiveAt)} 起可用` : '待生效'
      const expireLabel = expiresAt
        ? `${formatEffective(expiresAt)} 到期（${formatRemaining(expiresAt)}）`
        : ''
      /**
       * 千分位：只格式化**真正的数字**（100000000 → 100,000,000）。
       * ⚠ 不能写 `Number(x)`：`Number(null) === 0`，未知会被抹成「剩余 0」
       * （1.0.13 的「未知显示成剩余 0」就是这个形态）。非数字原样输出，与加千分位之前一致。
       * 固定 `en-US`：逗号分隔不随浏览器语言变（有的语言用点/空格）。
       */
      const thousands = (value) => (typeof value === 'number' && Number.isFinite(value) ? value.toLocaleString('en-US') : `${value}`)
      /** 第一行：不含「到期」那句（剩余 + 计划名 / 何时起可用）。 */
      const head = pending === true
        ? effectiveLabel
        : `剩余 ${thousands(remaining)}/${thousands(total)}${planName ? ` · ${planName}` : ''}`
      /** 两行排版时，到期那句自己占第二行（没有到期信息就只有一行，不留空行）。 */
      const lines = splitCaption === true
        ? (expireLabel ? [head, expireLabel] : [head])
        : [`${head}${expireLabel ? ` · ${expireLabel}` : ''}`]
      const captionClass = splitCaption === true ? 'zsp-muted zsp-meter-caption zsp-meter-caption-split' : 'zsp-muted zsp-meter-caption'
      return h(
        'div',
        { className: 'zsp-meter' },
        h(
          'div',
          { className: 'zsp-bar', 'data-pending': pending === true },
          h('span', { style: { width: `${percent}%` } }),
        ),
        lines.length === 1
          ? h('span', { className: captionClass }, lines[0])
          : lines.map((line, i) => h('span', { className: captionClass, key: i }, line)),
      )
    }

    /**
     * 卡片标题行的可编辑昵称：点一下变输入框，Enter 提交 / Esc 或失焦取消。
     * 什么都不填直接失焦 = 不改名。
     */
    function NicknameEdit(props) {
      const { nickname, busy, onCommit } = props
      const [editing, setEditing] = useState(false)
      const [draft, setDraft] = useState(nickname)
      const inputRef = useRef(undefined)

      useEffect(() => {
        if (editing === true) {
          setDraft(nickname)
          /** 进入编辑态后自动聚焦并全选，方便整段替换。 */
          inputRef.current?.focus()
          inputRef.current?.select()
        }
      }, [editing, nickname])

      if (editing !== true) {
        return h(
          'button',
          {
            type: 'button',
            className: 'zsp-name zsp-name-edit',
            title: '点击重命名',
            disabled: busy,
            onClick: () => setEditing(true),
          },
          nickname,
        )
      }
      return h('input', {
        ref: inputRef,
        className: 'zsp-name-input',
        value: draft,
        disabled: busy,
        maxLength: 40,
        'aria-label': '账号备注',
        onChange: (event) => setDraft(event.target.value),
        onKeyDown: (event) => {
          if (event.key === 'Enter') {
            const next = draft.trim()
            if (next.length > 0 && next !== nickname) onCommit(next)
            setEditing(false)
          } else if (event.key === 'Escape') {
            setEditing(false)
          }
        },
        onBlur: () => setEditing(false),
      })
    }
    /**
     * OpenAI 兼容端点状态行（0.9.5）：网关常开，鉴权只认分发 key（面板下方生成）。
     * 这里只显示运行状态与 baseURL；开关保留给「彻底关闭网关」的场景。
     */
    function OpenAiGatewaySection(props) {
      const { gateway, busy, onChanged } = props
      const [toggling, setToggling] = useState(false)
      const [lanToggling, setLanToggling] = useState(false)
      const [rowError, setRowError] = useState(undefined)
      if (gateway === undefined) return null
      const effectiveOn = gateway.running === true
      const lanSaved = gateway.lanInSettings === true
      const lanBound = gateway.lan === true

      const toggle = async () => {
        setToggling(true)
        setRowError(undefined)
        try {
          await api('/openai-gateway', { enabled: gateway.enabledInSettings !== true })
          if (typeof onChanged === 'function') await onChanged()
        } catch (error) {
          setRowError(error instanceof Error ? error.message : String(error))
        } finally {
          setToggling(false)
        }
      }
      const toggleLan = async () => {
        setLanToggling(true)
        setRowError(undefined)
        try {
          await api('/openai-gateway', { lan: !lanSaved })
          if (typeof onChanged === 'function') await onChanged()
        } catch (error) {
          setRowError(error instanceof Error ? error.message : String(error))
        } finally {
          setLanToggling(false)
        }
      }

      return h(
        'div',
        { className: 'zsp-group' },
        h(
          'div',
          { className: 'zsp-row' },
          h('span', { className: 'zsp-dot', 'data-on': effectiveOn }),
          h('span', { className: 'zsp-name' }, 'OpenAI 兼容端点'),
          h(
            'span',
            { className: 'zsp-muted', style: { flex: '1 1 auto', minWidth: 0 } },
            effectiveOn ? `运行中 · ${gateway.baseUrl ?? ''}` : '未运行（重启宿主后生效）',
          ),
          h(
            'span',
            { className: 'zsp-toggle-row' },
            h(Toggle, { checked: gateway.enabledInSettings === true, disabled: busy || toggling, onChange: () => void toggle() }),
          ),
        ),
        h(
          'div',
          { className: 'zsp-row' },
          h('span', { className: 'zsp-name' }, '开发：局域网'),
          h(
            'span',
            { className: 'zsp-muted', style: { flex: '1 1 auto', minWidth: 0 } },
            lanBound
              ? '已监听 0.0.0.0，用本机局域网 IP 访问。仍要分发 key。'
              : lanSaved
                ? '已打开。重启宿主后才会改成监听 0.0.0.0。'
                : '关闭。只允许本机 127.0.0.1。',
          ),
          h(
            'span',
            { className: 'zsp-toggle-row' },
            h(Toggle, {
              checked: lanSaved,
              disabled: busy || lanToggling,
              label: '开发：允许局域网访问 OpenAI 端点',
              onChange: () => void toggleLan(),
            }),
          ),
        ),
        rowError
          ? h('div', { className: 'zsp-error' }, rowError)
          : null,
      )
    }

    /**
     * 分发 key 管理区（0.9.8 重构：现代 API key 控制台形态）。
     *
     * 设计参照通行模式（OpenAI/Anthropic/Linear 控制台同款）：
     * - **卡片化列表**：每把 key 一张卡 —— 名字 + 状态 chip + 创建日期一行，
     *   用量进度条一行，操作按钮一行；不再是一条扁平行塞 7 个控件；
     * - **用量可视化**：已用/限额的进度条，≥90% 转危险色；不限额只显示已用；
     * - **限额预设分段选择**（100万/500万/2000万/不限）+ 自定义输入，取代
     *   旧版 ±100 万步进（要调到 4.2 亿得点 420 次）；
     * - **创建后一次性 token 强调卡**：成功色描边 + 「复制」按钮（clipboard）
     *   + 「我已保存」关闭 —— 明文只此一面，复制即忘；
     * - **两步删除确认**：第一次点变实底危险「确认删除」，3 秒不点自动回退；
     * - 创建表单**折叠**进「+ 新建 API Key」按钮，平时不占面板空间。
     *
     * ⚠ token 明文**只在创建响应里出现一次**（服务端契约：列表永不下发 token）。
     * ⚠ CRUD 请求体必须带 `id`（0.9.6 服务端契约）且失败冒泡成错误行（0.9.7）。
     */
    function DistributionKeysSection(props) {
      const { keys, accounts, busy, onChanged } = props
      const [creating, setCreating] = useState(false)
      /** 新建表单展开态（平时折叠，面板不再被三个空输入框占一行）。 */
      const [formOpen, setFormOpen] = useState(false)
      const [newName, setNewName] = useState('')
      const [newQuota, setNewQuota] = useState('')
      const [newAccount, setNewAccount] = useState('')
      const [freshToken, setFreshToken] = useState(undefined)
      const [copied, setCopied] = useState(false)
      /** CRUD 失败的错误行（此前 catch 后静默，按钮「没反应」无从排查）。 */
      const [opError, setOpError] = useState(undefined)
      /** 两步删除：武装中的 key id（3 秒不确认自动回退，CONFIRM_RESET_MS）。 */
      const [confirmDeleteId, setConfirmDeleteId] = useState(undefined)
      /** 每把 key 的限额编辑态（点「限额」进入，Escape/确认退出）。 */
      const [editingQuotaId, setEditingQuotaId] = useState(undefined)
      const [editingQuotaValue, setEditingQuotaValue] = useState('')

      useEffect(() => {
        if (confirmDeleteId === undefined) return undefined
        const timer = setTimeout(() => setConfirmDeleteId(undefined), CONFIRM_RESET_MS)
        return () => clearTimeout(timer)
      }, [confirmDeleteId])

      const create = async () => {
        setCreating(true)
        setOpError(undefined)
        try {
          const response = await fetch(`${API}/distribution-keys?op=create`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              name: newName,
              quotaTotal: newQuota.trim().length > 0 ? Number(newQuota) : null,
              accountId: newAccount.length > 0 ? newAccount : null,
            }),
          })
          const data = await response.json().catch(() => ({}))
          if (response.ok && typeof data?.key?.token === 'string') {
            setFreshToken(data.key.token)
            setCopied(false)
            setNewName(''); setNewQuota(''); setNewAccount('')
            setFormOpen(false)
            if (typeof onChanged === 'function') await onChanged()
          } else {
            setOpError(typeof data?.error === 'string' ? data.error : `创建失败（HTTP ${response.status}）`)
          }
        } catch (error) {
          setOpError(error instanceof Error ? error.message : String(error))
        } finally {
          setCreating(false)
        }
      }

      /**
       * CRUD 操作（禁用/启用、限额调节、删除）。
       *
       * ⚠ 0.9.6 的坑：调用点都改成了 `op(key.id, …)`，但这里的序列化键名
       * 还是 `token` —— 服务端按 `body.id` 定位（token 已不下发），发出的
       * body 里根本没有 `id` 键 ⇒ 永远 400「需要 id」。且此前 catch 后静默，
       * 按钮看起来就是「没反应」。键名与服务端契约绑定，错误必须冒泡。
       */
      const op = async (id, opName, body = {}) => {
        try {
          const response = await fetch(`${API}/distribution-keys?op=${opName}`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ id, ...body }),
          })
          const data = await response.json().catch(() => ({}))
          if (!response.ok || data?.ok !== true) {
            throw new Error(typeof data?.error === 'string' ? data.error : `HTTP ${response.status}`)
          }
          setOpError(undefined)
          if (typeof onChanged === 'function') await onChanged()
        } catch (error) {
          setOpError(error instanceof Error ? error.message : String(error))
        }
      }

      /** 复制新 key 明文（clipboard API 失败时降级：明文本就 user-select:all 可手动选）。 */
      const copyFreshToken = async () => {
        try {
          await navigator.clipboard.writeText(freshToken)
          setCopied(true)
        } catch {
          setCopied(false)
        }
      }

      if (keys === undefined) return null
      const keyList = Array.isArray(keys) ? keys : []
      return h(
        'div',
        { className: 'zsp-group' },
        /** 头部：标题 + 数量 chip + 新建按钮（表单折叠进它）。 */
        h('div', { className: 'zsp-row' },
          h('span', { className: 'zsp-name' }, 'API Keys'),
          h('span', { className: 'zsp-count' }, `${keyList.length} 把`),
          h('span', { className: 'zsp-muted', style: { flex: '1 1 auto' } },
            '独立计量与限额；额度用尽即拒绝'),
          h('button', {
            className: 'zsp-btn',
            'data-primary': formOpen !== true,
            onClick: () => setFormOpen(formOpen !== true),
            disabled: busy,
          }, formOpen ? '收起' : '+ 新建 API Key'),
        ),
        formOpen === true
          ? h('div', { className: 'zsp-add' },
              h('input', { className: 'zsp-name-input', placeholder: '备注（给谁用）', value: newName, onChange: (e) => setNewName(e.target.value), style: { maxWidth: '200px' } }),
              h('select', { className: 'zsp-name-input', value: newAccount, onChange: (e) => setNewAccount(e.target.value), style: { maxWidth: '220px' } },
                h('option', { value: '' }, '不限账号（用整个池）'),
                (accounts ?? []).map((a) => h('option', { key: a.id, value: a.id }, `#${a.index} ${a.nickname}`))),
              h('div', { className: 'zsp-quotafield' },
                h('span', { className: 'zsp-muted' }, '限额：'),
                h('button', { className: 'zsp-btn', 'data-selected': newQuota === '', onClick: () => setNewQuota(''), disabled: busy }, '不限'),
                [1_000_000, 5_000_000, 20_000_000].map((preset) =>
                  h('button', {
                    className: 'zsp-btn',
                    'data-selected': newQuota === String(preset),
                    key: preset,
                    onClick: () => setNewQuota(String(preset)),
                    disabled: busy,
                  }, formatTokens(preset)),
                ),
                h('input', {
                  className: 'zsp-quota-input',
                  placeholder: '自定义 tokens',
                  value: newQuota,
                  onChange: (e) => setNewQuota(e.target.value.replace(/[^\d]/g, '')),
                }),
              ),
              h('button', { className: 'zsp-btn', 'data-primary': true, onClick: () => void create(), disabled: busy || creating },
                creating ? '生成中…' : '生成'),
            )
          : null,
        /** 新 key 明文强调卡：只此一面，带复制 + 已保存关闭。 */
        freshToken !== undefined
          ? h('div', { className: 'zsp-token-card' },
              h('span', { className: 'zsp-ok' }, '新 key 已生成 —— 现在复制保存，关闭后无法再次查看：'),
              h('code', { className: 'zsp-token-value' }, freshToken),
              h('div', { className: 'zsp-row' },
                h('button', { className: 'zsp-btn', 'data-primary': copied !== true, onClick: () => void copyFreshToken() },
                  copied ? '已复制 ✓' : '复制'),
                h('button', { className: 'zsp-btn', onClick: () => setFreshToken(undefined) }, '我已保存'),
              ),
            )
          : null,
        opError !== undefined
          ? h('div', { className: 'zsp-row' },
              h('span', { className: 'zsp-error', 'data-error': 'true',
                title: '点此忽略', onClick: () => setOpError(undefined) }, `分发 key 操作失败：${opError}`))
          : null,
        keyList.length === 0 && freshToken === undefined
          ? h('div', { className: 'zsp-empty' },
              h('span', { className: 'zsp-muted' }, '还没有 API Key —— 网关开启后，所有请求都需要一把 key 鉴权。'),
              h('button', { className: 'zsp-btn', 'data-primary': true, onClick: () => setFormOpen(true), disabled: busy }, '生成第一把'),
            )
          : null,
        keyList.map((key) => {
          const used = (key.usage.inputTokens ?? 0) + (key.usage.outputTokens ?? 0)
          const limited = key.quotaTotal !== null && key.quotaTotal !== undefined
          const percent = limited && key.quotaTotal > 0 ? Math.min(100, Math.round((used / key.quotaTotal) * 100)) : 0
          const hot = limited && percent >= 90
          const accountName = key.accountId
            ? ((accounts ?? []).find((a) => a.id === key.accountId)?.nickname ?? `#${String(key.accountId).slice(0, 8)}`)
            : null
          const confirmingDelete = confirmDeleteId === key.id
          const editingQuota = editingQuotaId === key.id
          return h('div', { key: key.id, className: 'zsp-keycard', 'data-disabled': key.enabled !== true },
            /** 行 1：名字 + 状态 chip + 钉定 chip + 创建日期。 */
            h('div', { className: 'zsp-keyhead' },
              h('span', { className: 'zsp-dot', 'data-on': key.enabled === true }),
              h('span', { className: 'zsp-name' }, key.name),
              h('span', { className: 'zsp-chip', 'data-limited': key.enabled !== true }, key.enabled ? '启用' : '已禁用'),
              accountName !== null ? h('span', { className: 'zsp-chip' }, `钉定 ${accountName}`) : null,
              h('span', { className: 'zsp-spacer' }),
              h('span', { className: 'zsp-keydate' },
                `创建于 ${new Date(key.createdAt).toLocaleDateString([], { month: 'numeric', day: 'numeric' })}`),
            ),
            /** 行 2：用量进度条 + 数值。 */
            h('div', { className: 'zsp-meter-block' },
              h('div', { className: 'zsp-bar', 'data-hot': hot === true },
                h('span', { style: { width: `${limited ? percent : Math.min(100, Math.round((used / 10_000_000) * 100))}%` } })),
              h('span', { className: 'zsp-muted' },
                limited
                  ? `${formatTokens(used)} / ${formatTokens(key.quotaTotal)} tokens · ${key.usage.requests} 次请求`
                  : `${formatTokens(used)} tokens 已用 · 不限额 · ${key.usage.requests} 次请求`),
            ),
            /** 行 3：操作。限额编辑态展开为预设分段 + 自定义输入；删除两步确认。 */
            h('div', { className: 'zsp-actions' },
              editingQuota
                ? h('div', { className: 'zsp-quotafield' },
                    h('button', { className: 'zsp-btn', 'data-selected': editingQuotaValue === '', onClick: () => setEditingQuotaValue(''), disabled: busy }, '不限'),
                    [1_000_000, 5_000_000, 20_000_000].map((preset) =>
                      h('button', {
                        className: 'zsp-btn',
                        'data-selected': editingQuotaValue === String(preset),
                        key: preset,
                        onClick: () => setEditingQuotaValue(String(preset)),
                        disabled: busy,
                      }, formatTokens(preset)),
                    ),
                    h('input', {
                      className: 'zsp-quota-input',
                      placeholder: '自定义 tokens',
                      value: editingQuotaValue,
                      onChange: (e) => setEditingQuotaValue(e.target.value.replace(/[^\d]/g, '')),
                    }),
                    h('button', {
                      className: 'zsp-btn', 'data-primary': true, disabled: busy,
                      onClick: () => {
                        void op(key.id, 'update', { quotaTotal: editingQuotaValue.trim().length > 0 ? Number(editingQuotaValue) : null })
                        setEditingQuotaId(undefined)
                      },
                    }, '保存'),
                    h('button', { className: 'zsp-btn', onClick: () => setEditingQuotaId(undefined) }, '取消'),
                  )
                : h('button', {
                    className: 'zsp-btn', disabled: busy,
                    onClick: () => { setEditingQuotaId(key.id); setEditingQuotaValue(key.quotaTotal === null || key.quotaTotal === undefined ? '' : String(key.quotaTotal)) },
                  }, `限额：${limited ? formatTokens(key.quotaTotal) : '不限'}`),
              h('button', {
                className: 'zsp-btn', disabled: busy,
                onClick: () => void op(key.id, 'update', { enabled: key.enabled !== true }),
              }, key.enabled ? '禁用' : '启用'),
              h('span', { className: 'zsp-spacer' }),
              confirmingDelete
                ? h('button', {
                    className: 'zsp-btn', 'data-confirm': true, disabled: busy,
                    onClick: () => { setConfirmDeleteId(undefined); void op(key.id, 'delete') },
                  }, '确认删除？')
                : h('button', {
                    className: 'zsp-btn', 'data-danger': true, disabled: busy,
                    onClick: () => setConfirmDeleteId(key.id),
                  }, '删除'),
            ),
          )
        }),
      )
    }

    /**
     * 赠送额度领取区（面板底部）。
     *
     * ## 为什么不是「先查列表再点领取」
     *
     * 2026-10-28 分析官方 ZCode 客户端日志（2962 次 RPC）得出：
     *
     * | RPC | 全天调用次数 |
     * |---|---|
     * | `coding-plan-subscription.getManualClaimPlanPreviews`（`/billing/preview`） | **0** |
     * | `coding-plan-subscription.claimManualPlan`（`/billing/claim`） | 1（用户点击时） |
     *
     * 官方客户端**从不预判有没有活动**：它直接发 claim，用服务端返回的
     * `code`/`msg` 告诉用户结果。我们此前的「先查 preview，有才显示按钮」
     * 导致面板永远显示「暂无可领取」——因为 preview 恒空，而活动实际存在。
     *
     * 故改为**忠实执行 + 忠实报告**：填 `planId` 直接领，业务码原样显示
     * （`0` 成功 / `1003` 已领过 / `1005` 领完）。「有没有名额」由服务端裁决。
     *
     * ⚠ captcha 失败会原地重试一次（官方日志实证：一次点击里
     * `send_preflight outcome=error` → 6 秒后 `outcome=success`，因为阿里云
     * CDN 首轮抖动是常态）。这里是「按两次才领到」的服务端侧对策。
     */
    function ClaimSection(props) {
      const { accounts, busy, onClaimed, captcha, autoClaim, onToggleAutoClaim } = props
      /** accountId → { planId, loading, results, error } */
      const [state, setState] = useState({})
      const [open, setOpen] = useState(false)
      const [restarting, setRestarting] = useState(false)
      const [togglingAuto, setTogglingAuto] = useState(false)

      const patch = (id, next) => setState((prev) => ({ ...prev, [id]: { ...prev[id], ...next } }))

      /**
       * 探测活动：调 /claimable（官方 marketing/touch 发现端点，GET、零 captcha）。
       * **自动执行**（展开即探），结果存进 state 供渲染与领取使用。
       */
      const probe = useCallback(
        async (id) => {
          patch(id, { probing: true, error: undefined, results: undefined, emptyReason: undefined })
          try {
            /** /claimable 是 GET（id 走 query），不走 POST 版 api() 助手。 */
            const response = await fetch(`${API}/claimable?id=${encodeURIComponent(id)}`)
            const data = await response.json().catch(() => ({}))
            if (!response.ok) throw new Error(typeof data?.error === 'string' ? data.error : `HTTP ${response.status}`)
            const plans = Array.isArray(data.plans) ? data.plans : []
            /**
             * 三态（0.11.0）：旧实现把「探测失败」与「确实没有活动」写成同一句话，
             * 用户无法区分是服务端真没给，还是客户端拿挂了 —— 这正是
             * 「明明有活动却显示没有」最难排查的那一种。
             *
             * - `ok === false` → 探测失败（上游不可达 / 异常），红字；
             * - `sources.campaign === 0 && sources.records === 0` → 服务端确实没有投放，
             *   也没有领取记录；
             * - 其余空结果 → 未知（老版本宿主没带 sources）。
             */
            const emptyReason =
              plans.length > 0
                ? undefined
                : data.ok === false
                  ? 'failed'
                  : data.sources?.campaign === 0 && data.sources?.records === 0
                    ? 'none'
                    : 'unknown'
            patch(id, {
              probing: false,
              plans,
              sources: data.sources,
              emptyReason,
              ...(plans.length === 0
                ? {
                    error:
                      data.ok === false
                        ? `探测失败：${data.error ?? '上游不可达'}`
                        : emptyReason === 'none'
                          ? '服务端此刻没有向你投放活动（投放源与领取记录均为空）'
                          : '当前没有探测到可领取的活动',
                  }
                : {}),
            })
          } catch (caught) {
            patch(id, {
              probing: false,
              plans: [],
              emptyReason: 'failed',
              error: caught instanceof Error ? caught.message : String(caught),
            })
          }
        },
        [],
      )

      const claim = useCallback(
        async (id) => {
          /** plan_id 只来自探测结果 —— 没有手输路径（见渲染处注释）。 */
          const target = state[id]?.plans?.find((plan) => plan.claimed !== true) ?? state[id]?.plans?.[0]
          if (typeof target?.planId !== 'string' || target.planId.length === 0) {
            patch(id, { error: '当前没有探测到可领取的活动' })
            return
          }
          patch(id, { loading: true, error: undefined, results: undefined })
          try {
            /** campaignId：领取成功后服务端要 confirm 回执（0.9.7），探测结果里带着。 */
            const data = await api('/claim', {
              id,
              planId: target.planId,
              ...(typeof target.campaignId === 'string' ? { campaignId: target.campaignId } : {}),
            })
            patch(id, { loading: false, results: Array.isArray(data.results) ? data.results : [] })
            /**
             * ⚠ 必须**重新探测**，不能只改本地快照。
             *
             * 旧实现只 `patch` 了 results 并刷新余额：`state[id].plans` 还是领之前
             * 那份 `claimed:false`，于是按钮永远保持可点（用户报「领完不变灰」）。
             *
             * 服务端在领取成功后做两件事：撤投放（deliveries 变空）+ 写字
             * `billing/balance` 的 plans[]。重新探测能同时反映两者：
             * claimed 变 true、或整条从列表消失 —— 两种都让按钮失能。
             */
            await probe(id)
            /** 领取会改变余额（或生成 pending），刷新面板让进度条同步。 */
            if (typeof onClaimed === 'function') await onClaimed()
          } catch (caught) {
            patch(id, { loading: false, error: caught instanceof Error ? caught.message : String(caught) })
            /** 失败也探一次：可能在飞请求里其实成功了（幂等 1003），别让 UI 停在旧态。 */
            void probe(id)
          }
        },
        [onClaimed, probe, state],
      )

      /**
       * 展开时自动探测一次（探测零成本：GET、不烧 captcha）。
       * ⚠ effect 依赖 `open` 与 `accounts`；已探测过的账号跳过，避免反复请求投放端点。
       */
      useEffect(() => {
        if (open !== true) return
        for (const account of accounts) {
          if (state[account.id] !== undefined) continue
          void probe(account.id)
        }
      }, [open, accounts, probe, state])

      /** 自动领取开关（拨盘）：写入宿主 settings，重启后保持。 */
      const toggleAutoClaim = useCallback(async () => {
        if (typeof onToggleAutoClaim !== 'function') return
        setTogglingAuto(true)
        try {
          await onToggleAutoClaim(autoClaim?.enabled !== true)
        } finally {
          setTogglingAuto(false)
        }
      }, [autoClaim, onToggleAutoClaim])

      /**
       * ⚠ 所有 hooks 必须在任何早退之前调用。
       * 0.5.0 曾把 useCallback 放在 `return null` 之后 → 两次渲染 hook 数不一致
       * → React 抛 Rendered fewer hooks than expected → 整个面板白屏。
       *
       * 0.6.6 起「重启」改为**取指引**：端点不再替用户执行（杀进程 + 计划任务
       * 被火绒判毒，且宿主 Job Object 会连带杀死脚本），只返回用户可复制的
       * 启动命令。这里拿到后展示出来，让用户自己完成重启。
       *
       * @param {'plain' | 'debug'} mode `debug` 才带 `--remote-debugging-port`。
       */
      const restart = useCallback(async (mode = 'debug') => {
        setRestarting(true)
        try {
          const debugPort = mode === 'debug' ? captcha?.debugPort ?? 9229 : undefined
          const data = await api('/restart-cdp', { ...(debugPort !== undefined ? { debugPort } : {}) })
          /**
           * ⚠ 按 mode 分槽存：普通重启指引和带端口指引**不能互相覆盖**。
           * `__restart` 旧实现是单一槽位，点过「重启指引」再点「开调试端口重启」
           * 会互相顶替，用户看到的那条命令与当前提示语境对不上。
           */
          const slot = mode === 'debug' ? '__restartDebug' : '__restartPlain'
          setState((prev) => ({
            ...prev,
            [slot]: data?.command ?? '未拿到重启指引（请查看插件日志）',
            [`${slot}Note`]: data?.note,
          }))
        } catch (caught) {
          const slot = mode === 'debug' ? '__restartDebug' : '__restartPlain'
          setState((prev) => ({
            ...prev,
            [slot]: `获取指引失败：${caught instanceof Error ? caught.message : String(caught)}`,
          }))
        } finally {
          setRestarting(false)
        }
      }, [captcha])

      if (!Array.isArray(accounts) || accounts.length === 0) return null

      const captchaReachable = captcha !== undefined && captcha.reachable === true

      /**
       * 启动命令展示块：**只在这条提示旁边**出现。
       *
       * ⚠ 这些命令是「一份提示配一份上下文」，不能孤零零挂在组底部：
       * 用户看到的是「连不上调试端口」这行字，要复制的东西就得在它旁边，
       * 否则得来回滚动、还得自己判断该用哪一条。
       */
      const restartGuide = (slot) =>
        state[slot] !== undefined
          ? h(
              'div',
              { className: 'zsp-restart-guide' },
              h('div', { className: 'zsp-muted' }, state[`${slot}Note`] ?? '请手动完成重启：'),
              /** 命令用 code 块展示（user-select:all，点一下全选，方便复制）。 */
              h('code', { className: 'zsp-plan-id' }, state[slot]),
            )
          : null

      return h(
        'div',
        { className: 'zsp-group' },
        h(
          'div',
          { className: 'zsp-row' },
          h('span', { className: 'zsp-name' }, '赠送额度'),
          h(
            'span',
            { className: 'zsp-muted' },
            captchaReachable
              ? '展开即自动探测活动（零 captcha），领取才需要 captcha'
              : '展开即自动探测活动；日常调用模型不受影响，只有领取需要 captcha',
          ),
          h('span', { className: 'zsp-spacer' }),
          /**
           * ⚠ 两件事别混成一件：
           * - **重载插件**：任何模式下重启都行，与 `--remote-debugging-port` 无关；
           * - **开调试端口**：只为 captcha 载体。
           *
           * 0.6.6 起按钮只做「取指引」：点击后展示可复制的启动命令，由**用户**
           * 自己退出并重开 —— 插件不再杀进程（杀进程 + 计划任务被火绒判毒，
           * 且宿主 Job Object 会连带杀死执行脚本）。
           */
          captchaReachable
            ? h(
                'button',
                {
                  className: 'zsp-btn',
                  onClick: () => void restart('plain'),
                  disabled: busy || restarting,
                  title: '生成普通重启指引（重载插件，不带调试端口）',
                },
                restarting ? '获取中…' : '重启指引',
              )
            : h(
                'button',
                {
                  className: 'zsp-btn',
                  onClick: () => void restart('debug'),
                  disabled: busy || restarting,
                  title:
                    `${captcha?.reason ?? '需要宿主带调试端口启动才能产出 captcha'}。` +
                    '点击获取可直接复制的启动命令（由你手动执行）。',
                },
                restarting ? '获取中…' : '开调试端口重启',
              ),
          h(
            'button',
            { className: 'zsp-btn', onClick: () => setOpen((prev) => !prev), disabled: busy },
            open ? '收起' : '领取',
          ),
        ),
        /**
         * 载体不可用时，**提示句 + 启动命令紧贴在一起**（一句话 + 下面一行可复制命令）。
         * 提示句本身不重复按钮 tooltip 那串长文案：它太长，塞进行内会把按钮挤走。
         */
        captchaReachable
          ? null
          : h(
              'div',
              { className: 'zsp-row', style: { alignItems: 'flex-start', flexDirection: 'column', gap: '2px' } },
              h(
                'span',
                { className: 'zsp-muted', title: captcha?.reason ?? undefined },
                `连不上宿主调试端口 127.0.0.1:${captcha?.debugPort ?? 9229}：` +
                '先彻底退出 DSH 再带端口重开（日常对话不受影响）。',
              ),
              restartGuide('__restartDebug'),
            ),
        /**
         * 自动领取拨盘：**说明在左、开关在右**（与其他行的「标签 … 控件」同构）。
         * ⚠ 顺序不能反过来：右对齐是一列，开关放左边会与上面的按钮错位。
         */
        h(
          'div',
          { className: 'zsp-row', style: { alignItems: 'center' } },
          h(
            'span',
            { className: 'zsp-muted', style: { flex: '1 1 auto', minWidth: 0 } },
            autoClaim?.enabled === true
              ? `自动领取已开启：定时探测，发现新活动自动领取${autoClaimSeenNote(autoClaim)}`
              : '自动领取已关闭：探测仍然自动，领取需手动点',
          ),
          h(Toggle, {
            checked: autoClaim?.enabled === true,
            disabled: busy || togglingAuto,
            onChange: () => void toggleAutoClaim(),
            label: '自动领取',
          }),
        ),
        /**
         * 载体已就绪时，只有**用户主动点「重启指引」**才在拨盘下方出普通重启命令；
         * 带端口那份永远贴着上面的提示行，两份互不顶替（按 mode 分槽）。
         */
        restartGuide('__restartPlain'),
        open
          ? accounts.map((account) => {
              const slot = state[account.id] ?? {}
              /**
               * ⚠ 这里**没有 plan_id 输入框**：探测是自动的（展开即探），
               * plan_id 只作为**只读**标识展示。手工粘贴活动 id 的路径已移除 ——
               * 它只会让人填错、填过期的 id，然后白烧一次 captcha。
               */
              const plans = Array.isArray(slot.plans) ? slot.plans : []
              /**
               * ⚠ 服务端领取成功后不再投放该活动（deliveries 变空）⇒ 已领账号靠
               * `billing/balance` 的领取记录补显（claimed: true）。一视同仁：
               * 每个账号都显示全部已知活动，只是已领的没有领取按钮。
               *
               * ⚠ 刚领到的活动落在 `pending[]`（到期才进 `plans`），路由层已合并并带
               * `pending: true` / `effectiveAt`。这里要把它显示成「已领取 · 待生效 + 时间」，
               * 否则用户只会看到一行无名灰字，仍认为「没有活动」。
               */
              const claimable = plans.find((plan) => plan.claimed !== true)
              const planId = claimable?.planId ?? plans[0]?.planId
              const allClaimed = plans.length > 0 && claimable === undefined
              const pendingPlan = plans.find((plan) => plan.pending === true)
              const formatWhen = (ms) =>
                typeof ms === 'number' && Number.isFinite(ms)
                  ? new Date(ms).toLocaleString([], { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' })
                  : undefined
              /** 三态文案：探测失败 / 已领（待生效）/ 确实没有活动 —— 三者不可混说。 */
              const emptyHint =
                slot.emptyReason === 'failed'
                  ? slot.error
                  : slot.emptyReason === 'none'
                    ? '服务端此刻没有向你投放活动（投放源与领取记录均为空）'
                    : '当前没有探测到可领取的活动'
              return h(
                'div',
                { key: account.id, className: 'zsp-row', style: { alignItems: 'flex-start' } },
                h('span', { className: 'zsp-muted', style: { minWidth: '96px' } }, `#${account.index} ${account.nickname}`),
                h(
                  'div',
                  { className: 'zsp-meter', style: { flex: '1 1 auto' } },
                  h('code', { className: 'zsp-plan-id' }, planId ?? '—'),
                  typeof plans[0]?.name === 'string' && plans[0].name.length > 0
                    ? h('span', { className: 'zsp-muted' }, plans[0].name)
                    : null,
                  typeof plans[0]?.grantUnits === 'number'
                    ? h('span', { className: 'zsp-muted' }, `+${plans[0].grantUnits.toLocaleString()} ${plans[0].unitType ?? ''}`.trim())
                    : null,
                  slot.probing === true
                    ? h('span', { className: 'zsp-muted' }, '探测中…')
                    : plans.length > 1
                      ? h('span', { className: 'zsp-muted' }, `等 ${plans.length} 个活动`)
                      : null,
                  allClaimed && slot.loading !== true
                    ? h(
                        'span',
                        { className: 'zsp-muted' },
                        pendingPlan === undefined
                          ? '已领取'
                          : `已领取 · 待生效${formatWhen(pendingPlan.effectiveAt) === undefined ? '' : ` ${formatWhen(pendingPlan.effectiveAt)}`}${formatWhen(pendingPlan.expiresAt) === undefined ? '' : ` · ${formatWhen(pendingPlan.expiresAt)} 过期`}`,
                      )
                    : null,
                  slot.loading === true
                    ? h('span', { className: 'zsp-muted' }, '领取中…（captcha 失败会自动重试一次）')
                    : slot.error !== undefined
                      ? h('span', { className: slot.emptyReason === 'failed' ? 'zsp-error' : 'zsp-muted' }, slot.error)
                      : slot.results !== undefined
                        ? h(
                            'span',
                            { className: 'zsp-muted' },
                            slot.results
                              .map((item) => {
                                /** 忠实回传服务端裁决，不做含糊翻译。 */
                                if (item.ok === true) {
                                  return `✓ 领取成功${item.alreadyClaimed === true ? '（此前已领过，幂等）' : ''}`
                                }
                                /**
                                 * 风控（3012 → `RISK_BLOCKED`）单独一句（1.0.2）。
                                 *
                                 * 这不是普通的「失败了」：宿主在抛出 RISK_BLOCKED 前
                                 * **已自动清掉**该账号该模型的限流标记（pool.clearModelRateLimits，
                                 * 见 plan-client 的 risk 分支）—— 也就是说用户此刻就能重试。
                                 * 把「已自动清除…可立即重试」说出来，否则用户看到红字只会
                                 * 以为账号坏了、去换号或反复点；而 3012 的冷却惩罚是账号级的
                                 * （30 分钟 → 24 小时 → 停用），反复重试正是最坏的动作。
                                 */
                                if (item.code === 'RISK_BLOCKED') {
                                  return '⚠ 上游风控拦截（3012，非额度问题）：已自动清除本账号限流标记，可立即重试'
                                }
                                const code = item.code !== undefined ? `code ${item.code}` : `HTTP ${item.httpStatus}`
                                return `✗ ${code}：${item.message ?? item.error ?? '未知原因'}`
                              })
                              .join('；'),
                          )
                        : null,
                ),
                h(
                  'div',
                  { className: 'zsp-actions', style: { marginTop: 0 } },
                  h(
                    'button',
                    {
                      className: 'zsp-btn',
                      onClick: () => void claim(account.id),
                      disabled: busy || slot.loading === true || slot.probing === true || claimable === undefined,
                      title: claimable === undefined
                        ? (allClaimed
                            ? (pendingPlan === undefined ? '该账号已领取全部已知活动' : '该账号已领取该活动，正在待生效期（到点会计入额度）')
                            : emptyHint)
                        : `领取 ${claimable.planId}`,
                    },
                    slot.loading === true ? '领取中…' : allClaimed ? (pendingPlan === undefined ? '已领取' : '已领取 · 待生效') : '领取',
                  ),
                ),
              )
            })
          : null,
      )
    }

    /**
     * 池子**总额度**行（0.9.3 置顶，0.10.0 纳入未生效额度）：把各账号已加载的
     * 余额桶求和，按「到期时间分层」显示 —— 快过期的一组、日重置的一组。
     *
     * 为什么未生效的（`pending`，已领没到点）也要算进总额度：用户问的是
     * 「池子一共有多少 token」，不是「此刻能立刻花多少」。漏掉 pending 时，
     * 领取成功的 3 亿包在到点前完全不计入，总额度看起来像没领到。
     * 但两者语义不同（一个现在就能用，一个要等到点），所以：
     * - 分母 = 已生效 total + 未生效 grantUnits，分子只算**现在可用**的剩余；
     * - 未生效部分按**生效日**单独分层（带条纹），不提前并进现有分层 ——
     *   否则「3 亿 / 3 亿」出现在一个今天到期的层里，读起来像马上就能花。
     */
    function TotalQuota(props) {
      const { accounts, balances } = props
      if (!Array.isArray(accounts) || accounts.length === 0) return null
      const entries = accounts
        .map((account) => balances?.[account.id])
        .filter((balance) => balance?.ok === true && balance.enterprise !== true)
      if (entries.length === 0) return null
      /** 按到期日分层：同一天到期的桶合并成一组（日重置桶全部落在 23:59）。 */
      const byDay = new Map()
      /** 未生效额度按生效日分层（`expiresAt` 还是整份 plan 的作废时间）。 */
      const pendingByDay = new Map()
      let loaded = 0
      let pendingUnits = 0
      for (const balance of entries) {
        const buckets = Array.isArray(balance.buckets) && balance.buckets.length > 0
          ? balance.buckets
          : [{ remaining: balance.remaining, total: balance.total, expiresAt: balance.expiresAt }]
        for (const bucket of buckets) {
          const remaining = typeof bucket.remaining === 'number' ? bucket.remaining : 0
          const total = typeof bucket.total === 'number' ? bucket.total : 0
          if (total <= 0) continue
          loaded += 1
          const day = typeof bucket.expiresAt === 'number' && bucket.expiresAt > 0
            ? new Date(bucket.expiresAt).toISOString().slice(0, 10)
            : '—'
          const entry = byDay.get(day) ?? { remaining: 0, total: 0, expiresAt: undefined }
          entry.remaining += remaining
          entry.total += total
          if (typeof bucket.expiresAt === 'number' && bucket.expiresAt > 0) {
            entry.expiresAt = entry.expiresAt === undefined ? bucket.expiresAt : Math.min(entry.expiresAt, bucket.expiresAt)
          }
          byDay.set(day, entry)
        }
        for (const item of Array.isArray(balance.pending) ? balance.pending : []) {
          const units = Number(item?.grantUnits)
          if (!Number.isFinite(units) || units <= 0) continue
          pendingUnits += units
          const effectiveAt = typeof item.effectiveAt === 'number' && item.effectiveAt > 0 ? item.effectiveAt : undefined
          const key = effectiveAt === undefined ? '—' : new Date(effectiveAt).toISOString().slice(0, 10)
          const entry = pendingByDay.get(key) ?? { units: 0, effectiveAt: undefined, expiresAt: undefined }
          entry.units += units
          if (effectiveAt !== undefined) {
            entry.effectiveAt = entry.effectiveAt === undefined ? effectiveAt : Math.min(entry.effectiveAt, effectiveAt)
          }
          if (typeof item.expiresAt === 'number' && item.expiresAt > 0) {
            entry.expiresAt = entry.expiresAt === undefined ? item.expiresAt : Math.min(entry.expiresAt, item.expiresAt)
          }
          pendingByDay.set(key, entry)
        }
      }
      if (loaded === 0 && pendingUnits <= 0) return null
      const groups = [...byDay.entries()].sort((a, b) => (a[1].expiresAt ?? Infinity) - (b[1].expiresAt ?? Infinity))
      const pendingGroups = [...pendingByDay.entries()]
        .sort((a, b) => (a[1].effectiveAt ?? Infinity) - (b[1].effectiveAt ?? Infinity))
      /** 分子只有已经能花的；分母含待生效 —— 否则「待生效」那几行等于没进总额度。 */
      const totalRemaining = groups.reduce((sum, [, g]) => sum + g.remaining, 0)
      const activeAll = groups.reduce((sum, [, g]) => sum + g.total, 0)
      const totalAll = activeAll + pendingUnits
      const pendingLabel = pendingUnits > 0 ? ` · 其中待生效 ${formatTokens(pendingUnits)}` : ''
      return h(
        'div',
        { className: 'zsp-group zsp-total' },
        h(
          'div',
          { className: 'zsp-row' },
          h('span', { className: 'zsp-name' }, '总额度'),
          h(
            'span',
            { className: 'zsp-muted' },
            `${formatTokens(totalRemaining)} / ${formatTokens(totalAll)} tokens${pendingLabel} · ${entries.length}/${accounts.length} 个账号已加载`,
          ),
        ),
        groups.map(([day, group]) =>
          h(
            'div',
            { key: day, className: 'zsp-row', style: { paddingLeft: '18px' } },
            h('span', { className: 'zsp-muted', style: { minWidth: '150px' } },
              `${day === '—' ? '无到期' : formatEffective(group.expiresAt)} 到期`),
            h(
              'div',
              { className: 'zsp-meter', style: { flex: '1 1 auto' } },
              h('div', { className: 'zsp-bar' },
                h('span', { style: { width: `${group.total > 0 ? Math.max(0, Math.min(100, Math.round((group.remaining / group.total) * 100))) : 0}%` } })),
              h('span', { className: 'zsp-muted zsp-meter-caption' },
                `${formatTokens(group.remaining)} / ${formatTokens(group.total)}`),
            ),
          ),
        ),
        /**
         * 未生效额度单独分层：条纹 + 生效时间。与上方实色分层并排的用意是
         * 「总额度里有多少还没到点」一眼可见 —— 合并进同一层会误导成现在可花。
         */
        pendingGroups.map(([key, group]) =>
          h(
            'div',
            { key: `pending-${key}`, className: 'zsp-row', style: { paddingLeft: '18px' } },
            h('span', { className: 'zsp-muted', style: { minWidth: '150px' } },
              `${group.effectiveAt === undefined ? '待生效' : `${formatEffective(group.effectiveAt)} 起可用`}`),
            h(
              'div',
              { className: 'zsp-meter', style: { flex: '1 1 auto' } },
              h('div', { className: 'zsp-bar', 'data-pending': true },
                h('span', { style: { width: '100%' } })),
              h('span', { className: 'zsp-muted zsp-meter-caption' },
                `${formatTokens(group.units)} tokens 待生效${group.expiresAt === undefined ? '' : ` · ${formatEffective(group.expiresAt)} 到期`}`),
            ),
          ),
        ),
      )
    }

    /**
     * 单个账号卡片：状态点、可编辑昵称、渠道、限流 chips、余额条、操作按钮。
     * 按钮只有两个：「使用」（置顶，下次请求即用它）与「删除」。
     */
    function AccountCard(props) {
      const { account, balance, busy, modelListVisible, onToggleModelList, confirmId, setConfirmId, onRemove, onRename, onResetLimit } = props
      /** Host 下发的是 `modelRateLimits` 对象（model → resetAt），摊平成 chips。 */
      const limited = Object.entries(account.modelRateLimits ?? {})
        .map(([model, resetAt]) => ({ model, resetAt }))
        .filter((item) => Number(item.resetAt) > Date.now())
      /**
       * 风控痕迹（1.0.2）：`/summary` 的账号视图带 `riskBlocked`（来源 `last_error`
       * 里是否出现过 3012 / unusual activity，见 manage-routes 的 riskBlockedOf）。
       *
       * 为什么值得一条 chip：3012 的惩罚是**账号级冷却**（30 分钟 → 24 小时 →
       * 停用），而用户从界面上看不出任何区别 —— 他会一直点领取/重试，正是最坏的
       * 动作。chip 兼作「清除限流」入口：它本身是按钮，点一下清掉本账号全部标记
       * （含 `last_error`），账号立刻恢复可用。
       *
       * 注意与上面 `limited` 并存是**正常**的：风控与额度耗尽可以同时发生。
       */
      const riskBlocked = account.riskBlocked === true
      return h(
        'div',
        { className: 'zsp-card', 'data-hidden': modelListVisible === false },
        h(
          'div',
          { className: 'zsp-row' },
          h('span', { className: 'zsp-dot', 'data-on': account.enabled === true }),
          h(NicknameEdit, {
            nickname: account.nickname,
            busy,
            onCommit: (next) => onRename(next),
          }),
          h(
            'span',
            { className: 'zsp-muted' },
            `#${account.index} · ${channelLabel(account.channel)}`,
          ),
          limited.map((item) =>
            h(
              'span',
              {
                key: item.model,
                className: 'zsp-chip',
                'data-limited': 'true',
                title: '该账号在此模型上被上游判为额度用尽（1005/零内容），到达限时间自动解除；若模型实际可用，点 × 立即清除误判',
              },
              `${item.model} 限额至 ${formatReset(item.resetAt)}`,
              /** 清除误判（1.0.1）：「零内容两次升级」可能仍冤枉实际可用的模型，
               * chip 上的 × 是唯一不依赖 CLI 的自救入口。 */
              h(
                'button',
                {
                  type: 'button',
                  className: 'zsp-chip-x',
                  'aria-label': `清除 ${item.model} 的限流标记`,
                  disabled: busy,
                  onClick: () => onResetLimit?.(item.model),
                },
                '×',
              ),
            ),
          ),
          /**
           * 风控 chip（1.0.2）：**在模型栏这一行**（与限流 chip 同排），点它 = 清掉
           * 本账号全部限流标记 + `last_error`，账号立刻可重试。
           *
           * 文案写「曾触发上游风控」而不是「被风控封禁」：3012 也可能是误判
           * （用户实测拿到 3012 后同一请求重试即成功），把它说成封禁会让人白白换号。
           */
          riskBlocked
            ? h(
                'button',
                {
                  type: 'button',
                  key: '__risk',
                  className: 'zsp-chip',
                  'data-risk': 'true',
                  disabled: busy,
                  title: '该账号曾触发上游风控（3012 unusual activity），可点清除限流恢复（清掉本账号全部限流标记与错误文案；风控不是额度问题）',
                  onClick: () => onResetLimit?.(undefined),
                },
                '⚠ 曾触发风控 · 点清除限流恢复',
              )
            : null,
          /** 每栏最右侧的开关：负 margin 拉出卡片缩进，与统一行的开关同列。 */
          h(Toggle, {
            checked: modelListVisible === true,
            disabled: busy,
            onChange: (next) => onToggleModelList(next),
          }),
        ),
        balance === undefined
          ? null
          : balance.ok === true
            ? balance.enterprise === true
              ? h('span', { className: 'zsp-muted' }, '企业版：服务端不下发用量数字')
              : h(
                  React.Fragment,
                  null,
                  /**
                   * 额度桶**逐个**画条（0.6.8）：不同桶到期时间不同，
                   * 汇总条只会显示最早的那个，其余被吞掉。
                   * 单桶时与旧视图一致；多桶时每桶一条 + 自己的到期时间。
                   * （buckets 缺失 = 旧宿主 → 回退汇总条。）
                   */
                  Array.isArray(balance.buckets) && balance.buckets.length > 1
                    ? balance.buckets.map((bucket, index) =>
                        h(QuotaMeter, {
                          key: `${bucket.planId ?? 'bucket'}-${index}`,
                          remaining: bucket.remaining,
                          total: bucket.total,
                          planName: bucket.showName ?? `额度桶 ${index + 1}`,
                          expiresAt: bucket.expiresAt,
                        }),
                      )
                    : h(QuotaMeter, {
                        remaining: balance.remaining,
                        total: balance.total,
                        planName: balance.planName,
                        expiresAt: balance.expiresAt,
                      }),
                  (balance.pending ?? []).map((item, index) =>
                    h(
                      React.Fragment,
                      { key: `${item.planId ?? 'plan'}-${index}` },
                      h(QuotaMeter, {
                        pending: true,
                        effectiveAt: item.effectiveAt,
                        expiresAt: item.expiresAt,
                        planName: item.showName,
                      }),
                      h(
                        'span',
                        { className: 'zsp-muted', style: { fontSize: '11px' } },
                        `${item.showName ?? '额度'} ${formatPendingUnits(item)} tokens`,
                      ),
                    ),
                  ),
                )
            : h('span', { className: 'zsp-error' }, balance.error ?? '余额查询失败'),
        h(
          'div',
          { className: 'zsp-actions' },
          /**
           * ⚠ 0.7.0 移除「使用」按钮：统一选号默认按**到期时间**取号
           * （快过期先用，config.selectionOrder），手动置顶不再决定顺序 ——
           * 按钮也就失去了意义（0.6.9 的「点了没作用」反馈即源于此）。
           * 钉定栏位固定吃指定账号，本就不需要置顶。
           */
          confirmId === account.id
            ? h(
                'button',
                {
                  className: 'zsp-btn',
                  'data-danger': 'true',
                  disabled: busy,
                  onClick: () => {
                    setConfirmId(undefined)
                    onRemove()
                  },
                },
                '确认删除？',
              )
            : h(
                'button',
                {
                  className: 'zsp-btn',
                  'data-danger': 'true',
                  disabled: busy,
                  onClick: () => {
                    setConfirmId(account.id)
                    setTimeout(
                      () => setConfirmId((current) => (current === account.id ? undefined : current)),
                      CONFIRM_RESET_MS,
                    )
                  },
                },
                '删除',
              ),
        ),
      )
    }

    /**
     * 渠道选项（登录渠道与 lib/upstream-api.js 的 LOGIN_CHANNELS 对齐）。
     */
    const CHANNEL_OPTIONS = [
      { value: 'bigmodel', label: 'bigmodel', desc: '智谱开放平台 · bigmodel.cn', badge: '智' },
      { value: 'zai', label: 'zai', desc: 'Z.AI · z.ai', badge: 'Z' },
    ]

    /**
     * 现代化下拉（零依赖手写）：渠道徽标 + 两行选项 + hover 高亮 +
     * 点击外部关闭；不做键盘导航（用不到，从简）。
     */
    function ChannelSelect(props) {
      const { value, onChange, disabled } = props
      const [open, setOpen] = useState(false)
      const rootRef = useRef(undefined)

      const selected = CHANNEL_OPTIONS.find((item) => item.value === value) ?? CHANNEL_OPTIONS[0]

      useEffect(() => {
        if (open !== true) return undefined
        const onPointerDown = (event) => {
          if (rootRef.current !== undefined && !rootRef.current.contains(event.target)) setOpen(false)
        }
        document.addEventListener('pointerdown', onPointerDown, true)
        return () => document.removeEventListener('pointerdown', onPointerDown, true)
      }, [open])

      const commit = useCallback(
        (nextValue) => {
          if (!CHANNEL_OPTIONS.some((item) => item.value === nextValue)) return
          onChange(nextValue)
          setOpen(false)
        },
        [onChange],
      )

      const onKeyDown = useCallback(
        (event) => {
          /** 键盘只保留 Esc 关闭（一般用不到键盘选渠道，从简）。 */
          if (event.key === 'Escape') setOpen(false)
          else if (event.key === 'Tab') setOpen(false)
        },
        [],
      )

      return h(
        'div',
        { className: 'zsp-select', ref: rootRef, onKeyDown },
        h(
          'button',
          {
            type: 'button',
            className: 'zsp-select-trigger',
            'aria-haspopup': 'listbox',
            'aria-expanded': open === true,
            disabled,
            onClick: () => setOpen((current) => !current),
          },
          h('span', { className: 'zsp-badge' }, selected.badge),
          h('span', { className: 'zsp-select-label' }, selected.label),
          h('span', { className: 'zsp-select-desc' }, selected.desc),
          h('span', { className: 'zsp-caret', 'aria-hidden': 'true' }),
        ),
        open === true
          ? h(
              'div',
              { className: 'zsp-select-menu', role: 'listbox', 'aria-label': '登录渠道' },
              CHANNEL_OPTIONS.map((option) =>
                h(
                  'button',
                  {
                    key: option.value,
                    type: 'button',
                    role: 'option',
                    className: 'zsp-option',
                    'aria-selected': option.value === value,
                    onClick: () => commit(option.value),
                  },
                  h('span', { className: 'zsp-badge' }, option.badge),
                  h(
                    'span',
                    { className: 'zsp-option-text' },
                    h('span', null, option.label),
                    h('span', { className: 'zsp-select-desc' }, option.desc),
                  ),
                  h('span', { className: 'zsp-option-check', 'aria-hidden': 'true' }, '✓'),
                ),
              ),
            )
          : null,
      )
    }

    /**
     * 「添加账号」区块：渠道选择 → 发起授权 → 展示授权链接 → 轮询直到 ready。
     *
     * 两段式设备授权与 CLI 相同：Host 持 flowSecret，Client 只拿 authorizeUrl
     * 和 flowId，凭据永远不经过页面。
     */
    function AddAccountSection(props) {
      const { busy, onAdded } = props
      const [channel, setChannel] = useState('bigmodel')
      const [phase, setPhase] = useState('idle') // idle | starting | waiting | ready | failed
      const [flow, setFlow] = useState(undefined) // { flowId, authorizeUrl, pollIntervalMs }
      const [message, setMessage] = useState(undefined)
      const [copied, setCopied] = useState(false)
      const timerRef = useRef(undefined)

      useEffect(() => {
        /** 组件卸载/流程结束时停掉轮询定时器。 */
        return () => {
          if (timerRef.current !== undefined) clearTimeout(timerRef.current)
        }
      }, [])

      const stopPolling = useCallback(() => {
        if (timerRef.current !== undefined) {
          clearTimeout(timerRef.current)
          timerRef.current = undefined
        }
      }, [])

      const poll = useCallback(
        (flowId, intervalMs) => {
          timerRef.current = setTimeout(async () => {
            try {
              const outcome = await api('/login/poll', { flowId })
              if (outcome.status === 'pending') {
                poll(flowId, intervalMs)
                return
              }
              if (outcome.status === 'ready') {
                setPhase('ready')
                setMessage(
                  `${outcome.created === false ? '已更新' : '已添加'}账号「${outcome.account?.nickname ?? ''}」`,
                )
                stopPolling()
                if (typeof onAdded === 'function') onAdded()
                return
              }
              setPhase('failed')
              setMessage(outcome.error ?? '授权失败')
            } catch (caught) {
              setPhase('failed')
              setMessage(caught instanceof Error ? caught.message : String(caught))
            }
          }, intervalMs)
        },
        [onAdded, stopPolling],
      )

      const start = useCallback(async () => {
        stopPolling()
        setPhase('starting')
        setMessage(undefined)
        setCopied(false)
        try {
          const started = await api('/login/start', { channel })
          setFlow({ flowId: started.flowId, authorizeUrl: started.authorizeUrl, pollIntervalMs: started.pollIntervalMs ?? 2000 })
          setPhase('waiting')
          setMessage(undefined)
          poll(started.flowId, Math.max(1500, started.pollIntervalMs ?? 2000))
        } catch (caught) {
          setPhase('failed')
          setMessage(caught instanceof Error ? caught.message : String(caught))
        }
      }, [channel, poll, stopPolling])

      const cancel = useCallback(() => {
        stopPolling()
        setPhase('idle')
        setFlow(undefined)
        setMessage(undefined)
      }, [stopPolling])

      const copyLink = useCallback(async () => {
        if (flow?.authorizeUrl === undefined) return
        try {
          await navigator.clipboard.writeText(flow.authorizeUrl)
          setCopied(true)
        } catch {
          setCopied(false)
        }
      }, [flow])

      return h(
        'div',
        { className: 'zsp-add' },
        h(
          'div',
          { className: 'zsp-row' },
          h('span', { className: 'zsp-name' }, '添加账号'),
          h(ChannelSelect, {
            value: channel,
            onChange: setChannel,
            disabled: busy || phase === 'starting' || phase === 'waiting',
          }),
          phase === 'waiting' || phase === 'starting'
            ? h('button', { className: 'zsp-btn', onClick: cancel }, '取消')
            : h(
                'button',
                { className: 'zsp-btn', onClick: () => void start(), disabled: busy },
                phase === 'starting' ? '申请中…' : '发起登录',
              ),
        ),
        phase === 'starting' ? h('span', { className: 'zsp-muted' }, '正在向 ZCode 申请设备授权…') : null,
        phase === 'waiting' && flow !== undefined
          ? h(
              React.Fragment,
              null,
              h(
                'span',
                { className: 'zsp-muted' },
                '① 在浏览器打开授权链接并用对应站点的账号登录授权（链接 10 分钟内有效）：',
              ),
              h('a', { className: 'zsp-link', href: flow.authorizeUrl, target: '_blank', rel: 'noreferrer' }, flow.authorizeUrl),
              h(
                'div',
                { className: 'zsp-row' },
                h('button', { className: 'zsp-btn', onClick: () => void copyLink() }, copied ? '已复制' : '复制链接'),
                h('span', { className: 'zsp-muted' }, '② 授权完成后本面板会自动入池（无需其它操作）。'),
              ),
            )
          : null,
        phase === 'ready' ? h('p', { className: 'zsp-ok' }, message) : null,
        phase === 'failed' ? h('p', { className: 'zsp-error' }, message ?? '授权失败') : null,
      )
    }

    /**
     * 模型栏旁的「当前使用账号」（1.0.0，座位 `conversation.input.right`）。
     *
     * ## 何时显示
     *
     * **只当选中模型的 provider 属于本插件时**才渲染（workbuddy 徽标同款判定：
     * 按 `selection.provider` 归属，别的 provider 直接 `return null`）。
     * provider id 用前缀判 —— 统一栏位是 `zcode-start-plan`，
     * 账号栏位是 `zcode-start-plan-acct-<账号id>`。
     *
     * ## 为什么读路由状态而不是配置
     *
     * 统一选号**每次请求都可能换号**（快过期先用 / 忙标记 / 限流切换），
     * 所以「当前用的是谁」是进程内事实：plan-client 在真正派发前写进
     * `pool.noteRouted()`，这里读 `/routing` 的 `lastRouted`。
     *
     * ⚠ 本组件**不碰**模型座下的任何子座位（那些只被 renderSlot 调用、未声明）。
     */
    /**
     * 徽标用量弹窗的定位（1.0.14）：以触发器（徽标）的**竖轴为中心**、弹在**上方**。
     *
     * 返回可直接摊进 `style` 的四个值（`position: fixed` 坐标）：
     * - `left`：面板中线 = 徽标中线；再夹到视口内（左右各留 12px）；
     - `bottom`：徽标顶再往上 8px —— 用 `bottom` 而不是 `top`，面板高度变了
     *   （多行说明 / 换号）也不用重算，底边永远贴着徽标；
     - `arrowLeft`：小箭头的横向位置 = 徽标中线相对面板左缘的距离（被夹取时跟着算）；
     * - `placement`：`'above'`；上方实在放不下才翻到 `'below'`。
     *
     * 纯函数：徽标与面板尺寸都由调用处量好传进来，测试里可以直接喂数。
     *
     * ⚠ 宽度不再写死（1.0.14 实机第二次反馈）：面板按内容撑开，真实宽度只有浏览器
     * 排完版才知道。调用处把**量到的** `panelWidth` 传进来；还没量到（`null` / `undefined`）
     * 时返回 `null` —— 调用处据此先隐藏面板，量到再定位显示。这样面板不会先按某个
     * 估值出现、再跳到真实位置（「抖一下」）。窄视口下仍然夹到两侧各留 12px。
     */
    function placeUsagePopover(rect, viewport, panelHeight, panelWidth) {
      const MARGIN = 12
      const GAP = 8
      const vw = Math.max(0, viewport?.width ?? 0)
      const vh = Math.max(0, viewport?.height ?? 0)
      /** 没量到宽度就不定位（调用处先隐藏，等 ResizeObserver / 下一次 effect 回来）。 */
      if (typeof panelWidth !== 'number' || !Number.isFinite(panelWidth) || panelWidth <= 0) return null
      const centerX = rect.left + rect.width / 2
      const width = Math.min(Math.ceil(panelWidth), Math.max(0, vw - MARGIN * 2))
      const half = width / 2
      /** 中线对齐优先；贴边时整体平移，但两侧至少留 MARGIN。 */
      const left = Math.min(Math.max(centerX - half, MARGIN), Math.max(MARGIN, vw - MARGIN - width))
      const roomAbove = rect.top - GAP - MARGIN
      const placement = roomAbove >= panelHeight || roomAbove >= vh - rect.bottom - GAP - MARGIN
        ? 'above'
        : 'below'
      return {
        width,
        left,
        placement,
        bottom: placement === 'above' ? vh - rect.top + GAP : undefined,
        top: placement === 'below' ? rect.bottom + GAP : undefined,
        /** 箭头是 10px 的旋转方块（半宽 5），夹取留 6px 即可不出面板。 */
        arrowLeft: Math.min(Math.max(centerX - left, 6), width - 6),
      }
    }

    /**
     * 「已用 x%」的百分比文案：≥10% 取整，<10% 保留一位小数（否则 0.4% 会显示成
     * 「0%」，看着像没用量）；0 就写 0%。非零但不足 0.1% 写「<0.1%」——
     * `toFixed(1)` 会把它抹成「0.0%」，同样读成没用量。显示用，不参与运算。
     */
    function formatUsedPercent(ratio) {
      /** ⚠ `Number(null) === 0`：不先挡掉 null/undefined，未知会显示成「已用 0%」。 */
      if (ratio === null || ratio === undefined) return '—'
      const r = Number(ratio)
      /** 负数是数据错误（后端已 clamp 到 0–1），当未知处理，别显示成「0%」。 */
      if (!Number.isFinite(r) || r < 0) return '—'
      const pct = Math.min(1, r) * 100
      if (pct === 0) return '0%'
      /** 先定到一位小数再判档：否则 9.96 会落到「<10」分支显示成 10.0%。 */
      const tenths = Math.round(pct * 10) / 10
      if (tenths === 0) return '<0.1%'
      return tenths < 10 ? `${tenths.toFixed(1)}%` : `${Math.round(tenths)}%`
    }

    /**
     * 徽标用量弹窗（1.0.14）。`position: fixed` + Portal 到 `document.body`，
     * 外观照宿主「上下文使用量」弹窗的皮（同一套 token：菜单面、大圆角、
     * prominent 阴影、12/20 排版），所以和宿主自带弹窗是同一个控件家族。
     *
     * 内容**与设置页账号卡片一模一样**（用户明确要求，1.0.14 实机反馈）：
     *   ● **htbjs398**  #1 · bigmodel          ← 标题行（`zsp-row` / `zsp-dot` / `zsp-name`）
     *   ▓▓▓▓▓▓▓▓▓░░░░░░░░░░░░░░                 ← 进度条（`QuotaMeter`，画的是**剩余**）
     *   剩余 23778884/100000000 · GLM-5.4 · 12/28 09:00 到期（1 天 13 小时后）
     *
     * 怎么保证「一模一样」：**直接复用设置页那几个组件/class**（`QuotaMeter`、
     * `zsp-row`、`zsp-dot`、`zsp-name`、`zsp-muted`、`channelLabel`），而不是照着抄一份
     * 样式 —— 抄的那份迟早会漂移。条的颜色、高度、圆角、文案格式全由 `QuotaMeter` 决定。
     *
     * ⚠ 光复用 class 不够（1.0.14 实机第二次反馈）：样式表 `CSS` 是设置页 `Panel`
     * 用 `<style>` 注在**自己那棵树里**的，而本组件经 Portal 挂到 `document.body` ——
     * 脱离了那棵树，class 还在、规则一条都够不着：绿点 / 进度条 / 加粗昵称全部消失，
     * 文字退回浏览器默认样式。所以这里**把同一份 `CSS` 原样再注入一次**（同一个常量，
     * 不是抄的副本）：弹窗里每个 `.zsp-*` 与设置页命中完全相同的规则。
     * `CSS` 的每条选择器都以 `.zsp-` 开头（`@media` 内亦然），多注入一份不会碰到宿主
     * 或其它插件的任何元素。
     *
     * 面板自身**不再设** `fontSize` / `lineHeight` / `color`：设置页卡片的这三个值来自
     * `.zsp-panel`（12.5 / 18 / label-primary），这里原样照给 —— 否则昵称会被弹窗的
     * 灰色盖住、行高也对不上。宽度按内容撑开（`max-content`），说明文字与设置页一样
     * 一行排完；只在视口放不下时才收窄换行。
     * 面板位置仍以徽标中轴对称弹在上方（见 `placeUsagePopover`）。
     *
     * `usage`（`/routing` 的 `accounts[].usage`）：`{ used, total, remaining, planName, expiresAt }`；
     * `null` = 未知（企业版 / 还没拉到 / 拉取失败 / 没有额度桶）—— 按 `unknownReason`
     * 如实写原因，不拿 0 冒充「一点没用」。
     */
    function UsagePopover(props) {
      const { nickname, index, channel, enabled, usage, ratio, unknownReason, busy, onRefresh, style, arrowLeft, label, panelRef } = props
      /**
       * 三个数都得是有限数才算「已知」。只校验 `total > 0` 不够：
       * `QuotaMeter` 的 `remaining/total` 若为 `null`，会被 `Number(null) === 0` 画成
       * 「剩余 0」—— 一个缺了 `remaining` 的半截载荷会被显示成「额度用光」。
       */
      const numeric = (value) => typeof value === 'number' && Number.isFinite(value)
      const known =
        usage !== null &&
        usage !== undefined &&
        numeric(usage.used) &&
        numeric(usage.total) &&
        numeric(usage.remaining) &&
        usage.total > 0 &&
        numeric(ratio)
      /**
       * 未知的原因要说清。⚠ 只认后端**明确**给出的 `unknownReason`，不从 `quota.source`
       * 反推：`source` 只表达缓存状态（pending / failed / upstream），`upstream` 仅表示
       * 「余额拉到了」，企业版与「没有额度桶」的 `source` 完全相同。此前用
       * `source === 'upstream' && !usage` 反推企业版，把「后端版本不带 usage 字段」
       * 也误报成企业版（实测：设置页有额度，弹窗却说企业版）。
       * 企业版一句与设置页 `AccountCard` **同一措辞**。
       */
      const UNKNOWN_USAGE_TEXT = {
        pending: '用量加载中…',
        failed: '余额接口暂不可用',
        enterprise: '企业版：服务端不下发用量数字',
        'no-quota': '该账号名下暂无额度',
      }
      const unknownText = UNKNOWN_USAGE_TEXT[unknownReason] ?? '暂未取到用量'

      const panelStyle = {
        boxSizing: 'border-box',
        position: 'fixed',
        zIndex: 1100,
        /**
         * 宽度 = 设置页卡片那一行的自然宽度（一行排完，不折行）；视口窄时才收窄。
         * `max-content` 的最小值是最长的一个**不可断词**，`maxWidth` 兜住极端窄视口。
         */
        width: 'max-content',
        maxWidth: 'min(560px, calc(100vw - 24px))',
        padding: '12px 12px',
        border: 0,
        borderRadius: 'var(--dsw-radius-lg,16px)',
        background: 'var(--dsw-specific-menu,var(--dsw-alias-bg-layer-2))',
        backdropFilter: 'var(--dsw-menu-backdrop-filter)',
        '--dsw-elevation-stroke-color': 'var(--dsw-alias-border-l1)',
        boxShadow: 'var(--dsw-elevation-prominent)',
        /** 上下都放不下时（极矮视口）至少不出界。 */
        maxHeight: 'calc(100vh - 24px)',
        overflowY: 'auto',
        /** 与 `.zsp-panel` 同值：设置页卡片的三项排版就是从这里继承的。 */
        fontSize: '12.5px',
        lineHeight: '18px',
        color: 'var(--dsw-alias-label-primary)',
        cursor: 'default',
        ...style,
      }
      /** 右上角的图标按钮：与设置页卡片右上角的开关同一位置，不挤内容行。 */
      const cornerButtonStyle = {
        position: 'absolute',
        top: 6,
        right: 6,
        display: 'inline-flex',
        alignItems: 'center',
        justifyContent: 'center',
        width: 24,
        height: 24,
        padding: 0,
        border: 0,
        borderRadius: 8,
        background: 'transparent',
        color: 'var(--dsw-alias-label-tertiary)',
        cursor: busy ? 'default' : 'pointer',
      }
      /**
       * 标题行照设置页卡片的 `.zsp-row`（`gap: 8px`、左对齐）：状态点 + 加粗昵称 +
       * 灰色「#序号 · 渠道」。右侧留出刷新按钮的位置（它绝对定位在右上角）。
       */
      const rowStyle = { paddingRight: 24 }
      /** 对称小箭头：两条对角线拼成的 ◆ 旋转 45°，只画朝外的一半。 */
      const arrowStyle = {
        position: 'absolute',
        left: arrowLeft,
        width: 10,
        height: 10,
        transform: 'translate(-50%,0) rotate(45deg)',
        background: 'inherit',
        ...(style?.bottom !== undefined
          ? { bottom: -5, boxShadow: '2px 2px 0 0 var(--dsw-elevation-stroke-color,var(--dsw-alias-border-l1))' }
          : { top: -5, boxShadow: '-2px -2px 0 0 var(--dsw-elevation-stroke-color,var(--dsw-alias-border-l1))' }),
      }
      /**
       * 标题行与进度条之间的间距：与 `AccountCard` 内 `.zsp-row` 到 `QuotaMeter` 的视觉间隔一致。
       *
       * 宽度 = 这一整块**内容**的自然宽度（`max-content`）：面板是普通块级容器，子元素
       * 默认会被拉到面板那么宽，`.zsp-bar{width:100%}` 的 100% 指的正是这个被拉宽后的
       * 宽度 —— 条因此铺满整个弹窗。收紧成内容宽之后，蓝色进度条只和说明文字一样宽：
       * 第一行「剩余 x/y · 模型」变短，条就跟着变短（1.0.14 实机反馈：条按弹窗宽度自动缩）。
       * `maxWidth:100%` 兜住极端窄视口（说明文字被 `maxWidth` 压到折行时）。
       */
      const meterWrapStyle = { marginTop: 8, width: 'max-content', maxWidth: '100%' }
      const unknownStyle = { margin: 0, marginTop: 4 }
      /**
       * dialog 的可读名称把已知时的「已用 x%」一并带上：`QuotaMeter` 本身没有
       * progressbar 语义，这一句是读屏器唯一能拿到已用占比的地方（与徽标圆环同口径）。
       */
      const accessibleLabel = known ? `${label ?? '账号用量'}，已用 ${formatUsedPercent(ratio)}` : label ?? '账号用量'

      return h(
        'div',
        {
          role: 'dialog',
          'aria-label': accessibleLabel,
          'aria-busy': busy === true,
          /** 打开时由徽标把焦点移进来，键盘用户不必从文档末尾（Portal 的位置）Tab 回来。 */
          tabIndex: -1,
          style: panelStyle,
          ref: panelRef,
        },
        /** 同一份 `CSS`（见组件注释）：Portal 出来的树里没有设置页的 `<style>`。 */
        h('style', null, CSS),
        h('div', { style: arrowStyle, 'aria-hidden': 'true' }),
        /** 标题行：与 `AccountCard` 的标题行同一个结构。 */
        h(
          'div',
          { className: 'zsp-row', style: rowStyle },
          h('span', { className: 'zsp-dot', 'data-on': enabled === true }),
          h('span', { className: 'zsp-name' }, nickname ?? '账号'),
          h(
            'span',
            { className: 'zsp-muted' },
            index === null || index === undefined ? channelLabel(channel) : `#${index} · ${channelLabel(channel)}`,
          ),
        ),
        known
          ? h(
              /** `QuotaMeter` 不收 `style`，间距用包裹元素给。 */
              'div',
              { style: meterWrapStyle },
              h(QuotaMeter, {
                remaining: usage.remaining,
                total: usage.total,
                planName: usage.planName,
                expiresAt: usage.expiresAt,
                /** 只在弹窗里把说明拆成两行（设置页卡片保持一句话）。 */
                splitCaption: true,
              }),
            )
          : h('p', { className: 'zsp-muted', style: unknownStyle }, unknownText),
        h(
          'button',
          {
            type: 'button',
            className: 'zsp-usage-refresh',
            onClick: onRefresh,
            'aria-label': busy ? '正在刷新用量' : '刷新用量',
            /** 用 `aria-disabled` 而不是 `disabled`：`disabled` 会让按钮在 busy 时丢焦点。 */
            'aria-disabled': busy === true,
            style: cornerButtonStyle,
          },
          busy ? '…' : '↻',
        ),
      )
    }

    function ModelRouteBadge(props) {
      const { directory } = props || {}

      /**
       * 订阅宿主 model directory（workbuddy 实证写法）：
       * `directory.store` 是 `{ subscribe, getSnapshot }` 形态的外部 store。
       * 目录缺席（旧宿主 / 没有会话）时退化为不订阅、不显示。
       */
      const store = directory?.store
      const subscribe = useCallback(
        (listener) => (typeof store?.subscribe === 'function' ? store.subscribe(listener) : () => {}),
        [store],
      )
      const snapshot = useCallback(
        () => (typeof store?.getSnapshot === 'function' ? store.getSnapshot() : undefined),
        [store],
      )
      const selection = useSyncExternalStore(subscribe, snapshot, snapshot)?.current
      /** 只在「存在选中项」时轮询，避免空会话的空转。 */
      const hasSelection = selection !== null && selection !== undefined

      /** 只对本插件的模型出现；其它 provider 一律不渲染。 */
      const providerId = typeof selection?.provider === 'string' ? selection.provider : ''
      const mine = providerId.startsWith(PROVIDER_PREFIX)
      /** 账号栏位（`<provider>-acct-<账号id>`）= 钉定；统一栏位 = 自动选号。 */
      const pinned = providerId.includes('-acct-')
      const pinnedAccountId = pinned ? providerId.slice(providerId.indexOf('-acct-') + '-acct-'.length) : ''

      const [routing, setRouting] = useState(undefined)
      const [refreshing, setRefreshing] = useState(false)
      const mounted = useRef(true)
      const readSeq = useRef(0)

      /** 卸载闸：`refresh` 的迟到响应不得再写 state。 */
      useEffect(() => {
        mounted.current = true
        return () => {
          mounted.current = false
        }
      }, [])

      /**
       * 选中模型（基础 id）。必须带上：候选筛选（限流/忙）与准入判定都按
       * 「账号 × 模型」判，不带模型时 `/routing` 只能给出不看模型的结论。
       */
      const selectionModel =
        typeof selection?.model === 'string'
          ? selection.model
          : typeof selection?.modelId === 'string'
            ? selection.modelId
            : ''
      const baseModel = selectionModel.includes('@acct:')
        ? selectionModel.slice(0, selectionModel.indexOf('@acct:'))
        : selectionModel

      const refresh = useCallback(async (signal) => {
        const seq = ++readSeq.current
        const query = baseModel.length > 0 ? `?model=${encodeURIComponent(baseModel)}` : ''
        const response = await fetch(`${API}/routing${query}`, {
          credentials: 'same-origin',
          cache: 'no-store',
          headers: { accept: 'application/json' },
          ...(signal !== undefined ? { signal } : {}),
        })
        if (!response.ok) throw new Error(`HTTP ${response.status}`)
        const value = await response.json().catch(() => undefined)
        if (value?.ok !== true) throw new Error('routing response invalid')
        /** 旧响应不覆盖新响应（换号很快时会有并发读）。 */
        if (mounted.current && signal?.aborted !== true && seq === readSeq.current) setRouting(value)
        return value
      }, [baseModel])

      /** 只在「选中本插件模型」时轮询：别的模型下一次请求不会换号，没必要读。 */
      useEffect(() => {
        if (!mine || !hasSelection) {
          setRouting(undefined)
          return undefined
        }
        const controller = new AbortController()
        refresh(controller.signal).catch(() => {})
        const timer = setInterval(() => {
          refresh(controller.signal).catch(() => {})
        }, ROUTING_POLL_MS)
        return () => {
          clearInterval(timer)
          controller.abort()
        }
      }, [mine, hasSelection, refresh])

      /** 换号闪一下：`at` 变化 = 发生过一次真实路由变更。 */
      const [flash, setFlash] = useState(false)
      const lastSeenAt = useRef(undefined)
      useEffect(() => {
        const at = routing?.lastRouted?.at
        if (at === undefined) return undefined
        if (lastSeenAt.current !== undefined && lastSeenAt.current !== at) {
          setFlash(true)
          const handle = setTimeout(() => setFlash(false), 700)
          lastSeenAt.current = at
          return () => clearTimeout(handle)
        }
        lastSeenAt.current = at
        return undefined
      }, [routing?.lastRouted?.at])

      /**
       * 用量弹窗的开合状态（1.0.14）。⚠ 这组 hooks 必须留在 `if (!mine) return null`
       * **之前**：React 要求每次渲染 hook 数一致，放到早退后面会在「选中 → 取消选中」
       * 之间多/少调几个 hook，整块 composer 渲染崩掉（0.5.0 的 ClaimSection 踩过）。
       */
      const [usageOpen, setUsageOpen] = useState(false)
      const [popPos, setPopPos] = useState(null)
      const buttonRef = useRef(null)
      const panelRef = useRef(null)

      /**
       * 定位到当前徽标；量得到才写，量不到（测试假 DOM）保持 null 用兜底样式。
       *
       * 宽度取面板**真实** `offsetWidth`（按内容撑开，排完版才有）。首帧面板还没挂上 /
       * 宽度为 0 时 `placeUsagePopover` 返回 null，`popPos` 保持 null → 面板以
       * `visibility:hidden` 挂着（已参与排版、可被量到），下一次 `place()` 就能拿到宽度。
       */
      const place = useCallback(() => {
        const rect = buttonRef.current?.getBoundingClientRect?.()
        if (rect === undefined || typeof rect.left !== 'number') return
        const panelHeight = panelRef.current?.offsetHeight ?? 168
        const next = placeUsagePopover(
          { left: rect.left, top: rect.top, width: rect.width, bottom: rect.bottom },
          { width: window.innerWidth, height: window.innerHeight },
          panelHeight,
          panelRef.current?.offsetWidth,
        )
        if (next === null) return
        setPopPos((prev) =>
          prev !== null &&
          prev.left === next.left &&
          prev.width === next.width &&
          prev.placement === next.placement &&
          prev.arrowLeft === next.arrowLeft &&
          prev.top === next.top &&
          prev.bottom === next.bottom
            ? prev
            : next,
        )
      }, [])

      /** 打开期间：滚动的对话 / 窗口缩放 / 面板自身变高都要重新贴回徽标。 */
      useEffect(() => {
        if (!usageOpen) return undefined
        place()
        const onReflow = () => place()
        window.addEventListener('resize', onReflow)
        /** capture：对话列表在自己容器里滚动时不冒泡，只在捕获阶段能听到。 */
        window.addEventListener('scroll', onReflow, true)
        const observer = typeof ResizeObserver === 'function' && panelRef.current !== null
          ? new ResizeObserver(onReflow)
          : null
        if (observer !== null && panelRef.current !== null) observer.observe(panelRef.current)
        return () => {
          window.removeEventListener('resize', onReflow)
          window.removeEventListener('scroll', onReflow, true)
          observer?.disconnect()
        }
      }, [usageOpen, place])

      /**
       * 关闭：Escape、外部按下。徽标自己的按钮**不算**外部（见下）：开合只由
       * 它的 `onClick` 决定，否则点徽标会「先被这里关掉、再被 onClick 打开」。
       */
      useEffect(() => {
        if (!usageOpen) return undefined
        const onKey = (event) => {
          if (event.key === 'Escape') {
            event.stopPropagation()
            setUsageOpen(false)
          }
        }
        const onPointerDown = (event) => {
          const target = event.target
          /**
           * 徽标自身的点击不算「外部」：开合只由徽标的 `onClick` 决定。
           * 不能用「徽标 onPointerDown 置标记、监听里消费」——本监听挂在 document
           * 的**捕获**阶段，先于 React 在根容器派发的 onPointerDown 执行，
           * 标记永远是旧值（旧实现：点徽标关不掉，点外面第一次被吞）。
           */
          if (target instanceof Node && (buttonRef.current?.contains(target) ?? false)) return
          if (target instanceof Node && (panelRef.current?.contains(target) ?? false)) return
          setUsageOpen(false)
        }
       document.addEventListener('keydown', onKey, true)
       document.addEventListener('pointerdown', onPointerDown, true)
       return () => {
         document.removeEventListener('keydown', onKey, true)
         document.removeEventListener('pointerdown', onPointerDown, true)
       }
     }, [usageOpen])

      /**
       * 焦点：打开时移进面板（Portal 挂在 body 末尾，「刷新」在 Tab 序里排在
       * 发送按钮之后，键盘用户得绕一整圈），关闭时还给徽标 —— 否则焦点落在
      * 已被移除的节点上，退回 body。
      * 顺带兜一个「开着却没东西可显示」的状态：模型切走（`mine → false`）。
      * ⚠ 这里**不能**引用 `shown` / `shownAccountId`：它们在早退之后才算出来，
      * 早退之前读会触发 TDZ `ReferenceError`（测试「未选中时不渲染」抓到过）。
      */
     useEffect(() => {
       if (!usageOpen) return undefined
        if (!mine) {
         setUsageOpen(false)
         return undefined
       }
       panelRef.current?.focus?.()
       return () => {
         /** 只在焦点还留在面板里时才收回，外部点击别处时不抢。 */
         if (panelRef.current?.contains?.(document.activeElement)) buttonRef.current?.focus?.()
       }
      }, [usageOpen, mine])

     if (!mine) return null

      const routed = routing?.lastRouted ?? undefined

      /**
       * 显示的账号，按优先级取**确定值**，不出现「待路由」这种不确定文案：
       *
       * 1. **钉定栏位** → 直接用所选账号 id 在池子里查出昵称
       *    （选了哪个号就显示哪个号，绝不显示别的）；
       * 2. 有真实派发记录且记录的就是这个钉定账号 → 也用记录（带 modelId 提示）；
       * 3. **统一栏位有派发记录** → 显示真实路由到的账号；
       * 4. 统一栏位还没派发过 → 用 `/routing` 的 `preview`
       *    （与 pick 同一套「快过期先用」排序的第一个 = 下一条会用谁）；
       * 5. 以上都没有（空账号池）→ 才退回状态文案。
       */
      const accountsById = Array.isArray(routing?.accounts) ? routing.accounts : []
      const pinnedEntry = pinned
        ? accountsById.find((entry) => entry.accountId === pinnedAccountId)
        : undefined

      /** 统一栏位：真实记录优先，其次 preview。`usedRatio` 一律从 accounts 表取。 */
      const ratioOf = (accountId) => {
        const hit = accountsById.find((entry) => entry.accountId === accountId)
        return typeof hit?.usedRatio === 'number' ? hit.usedRatio : null
      }
      /**
       * 弹窗标题行的身份（1.0.14）：「● htbjs398 #1 · bigmodel」的序号 / 渠道 / 是否启用。
       * 三个来源（钉定 / 真实派发 / 预览）都按 accountId 回 `accounts[]` 取，保证与
       * 设置页卡片同一份数据；老后端不带这些字段时各自为 `undefined`，标题行只显示渠道兜底。
       */
      const identityOf = (accountId) => {
        const hit = accountId === undefined ? undefined : accountsById.find((entry) => entry.accountId === accountId)
        return { index: hit?.index, channel: hit?.channel, enabled: hit?.enabled }
      }
      const routedAccount =
        routed !== undefined && (!pinned || routed.accountId === pinnedAccountId)
          ? {
              nickname: routed.nickname,
              modelId: routed.modelId,
              usedRatio: ratioOf(routed.accountId),
              ...identityOf(routed.accountId),
              source: 'routed',
            }
          : undefined
      const previewAccount =
        !pinned && routedAccount === undefined && routing?.preview !== null && routing?.preview !== undefined
          ? {
              nickname: routing.preview.nickname,
              modelId: '',
              usedRatio:
                typeof routing.preview.usedRatio === 'number' ? routing.preview.usedRatio : null,
              ...identityOf(routing.preview.accountId),
              source: 'preview',
            }
          : undefined
      const pinnedAccount = pinnedEntry !== undefined
        ? {
            nickname: pinnedEntry.nickname,
            modelId: routedAccount?.modelId ?? '',
            usedRatio: ratioOf(pinnedAccountId),
            ...identityOf(pinnedAccountId),
            source: 'pinned',
          }
        : undefined

      const shown = routedAccount ?? pinnedAccount ?? previewAccount

      /**
       * **准入状态**（1.0.1 审计修复）：面板的「有额度」来自上游余额接口的
       * **所有**已激活桶，对话准入看的是**当前生效**的桶 + 当日硬过滤标记。
       * 两者可以同时成立 —— 这正是「本地显示额度开启、对话却提示额度耗尽」。
       * 徽标必须把这一层显式说出来，而不是继续把该账号显示成健康账号。
       */
      const quotaOf = (accountId) => {
        const hit = accountsById.find((entry) => entry.accountId === accountId)
        return hit?.quota ?? undefined
      }
      const shownAccountId = routedAccount !== undefined
        ? routed.accountId
        : pinned
          ? pinnedAccountId
          : routing?.preview?.accountId
      const shownQuota = shownAccountId === undefined ? undefined : quotaOf(shownAccountId)
      /** 已判定耗尽：上游 1005/1113/零内容标记，或缓存里的生效桶已过期。 */
      const exhausted = shownQuota?.limited === true || shownQuota?.expired === true
      /** 面板口径说「还有余额」但准入已经拒了 —— 需要显式警告。 */
      const quotaConflict = exhausted && shownQuota?.available === true
      const outcome = routed?.outcome
      const routedExhausted = routed !== undefined && routed.outcome === 'exhausted'
      /**
       * 风控痕迹（1.0.2）：`/routing` 的 `quota.riskBlocked`（来源 `last_error` 里
       * 是否出现过 3012 / unusual activity）。
       *
       * 为什么必须在**模型栏**上说：3012 的惩罚是账号级冷却（30 分钟 → 24 小时
       * → 停用），用户在模型栏那边看到的就是「对话突然失败」，反复重问等于自己
       * 把冷却攒满。徽标给出「该账号曾触发风控」+「可点清除限流恢复」就够了 ——
       * 它**不影响** `state` / 取名逻辑（账号仍然可用，`pool.pick` 不看 last_error）。
       */
      const riskBlocked = shownQuota?.riskBlocked === true

      /**
       * 只显示账号名，不加「钉定 / 当前账号」前缀 —— 徽标本身就是「当前使用账号」，
       * 再写一遍是冗余；钉定栏位与统一栏位的差别放在 tooltip 里说明。
       * 例外：准入已拒绝时必须在名字前加 ⚠，否则「显示有额度」的错觉还在。
       */
      const state = shown === undefined
        ? refreshing
          ? 'loading'
          : 'idle'
        : exhausted || routedExhausted
          ? 'exhausted'
          : riskBlocked
            ? 'risk'
            : 'live'
      /**
       * 前缀优先级：**耗尽 > 风控**。耗尽时已经有一个 ⚠，再加一个同类符号只会
       * 让两个状态混成一句看不懂的「⚠⚠」；风控的说明放在 tooltip 里逐条列出。
       */
      const label = shown !== undefined
        ? `${exhausted || routedExhausted ? '⚠ ' : riskBlocked ? '⚠ ' : ''}${shown.nickname}`
        : refreshing
          ? '读取中…'
          : '无可用账号'
      const tooltip = shown === undefined
        ? '账号池为空：先在插件面板登录添加账号'
        : [
            shown.source === 'pinned'
              ? '该栏位固定使用此账号'
              : shown.source === 'preview'
                ? '下一条请求将使用此账号（快过期先用）'
                : pinned
                  ? '该栏位固定使用此账号'
                  : '统一选号：下次请求可能换号',
            shown.modelId.length > 0 ? `上次：${shown.modelId}` : '',
            exhausted || routedExhausted
              ? `⚠ 该账号已被上游判定额度用尽${shownQuota?.reason !== undefined ? `（${shownQuota.reason}）` : ''}，下一次对话会直接换号或报错`
              : '',
            /**
             * 风控提示（1.0.2）：说清三件事 —— 是风控不是额度、容易被误判、
             * 面板里能一键恢复（点账号卡片上的「⚠ 曾触发风控 · 点清除限流恢复」chip）。
             */
            riskBlocked
              ? '⚠ 该账号曾触发上游风控（3012 unusual activity，不是额度问题，可能是误判）：到插件面板点该账号的「点清除限流恢复」即可恢复'
              : '',
            quotaConflict
              ? '面板显示仍有余额：那是已激活但尚未生效的额度包，对话只认当前生效的那一桶'
              : '',
            outcome === 'failed' || shownQuota?.source === 'failed'
              ? '余额接口暂不可用（面板数字可能滞后）'
              : '',
            /** 1.0.14：点击改为开 / 关用量弹窗；刷新挪进弹窗（打开时也会自动拉一次）。 */
            '点击查看用量',
          ].filter(Boolean).join(' · ')

      const checkNow = () => {
        if (refreshing) return
        setRefreshing(true)
        refresh()
          .catch(() => {})
          .finally(() => {
            if (mounted.current) setRefreshing(false)
          })
      }

      /**
       * 样式照抄 workbuddy 积分徽标（`@venshell/dsh-workbuddy-connect` 的
       * `wrapperStyle` / `buttonStyle$1` / `creditStyle`）：
       *
       * - 外层 `inline-flex` 容器负责与相邻控件的对齐（`translateY(2px)`）；
       * - 徽标本身是**透明、无边框、无圆角**的按钮，hover 只改文字色；
       * - 字号 11 / 行高 16 / `--dsw-alias-label-tertiary`，读起来像「模型名的注释」，
       *   而不是一个与模型选择器抢视觉重心的独立控件。
       *
       * 用内联样式而非 CSS 类：插槽贡献物在任何时刻都要和宿主 chrome 对齐，
       * 不依赖 <style> 的注入时机。
       */
      const wrapperStyle = {
        display: 'inline-flex',
        position: 'relative',
        alignItems: 'center',
        transform: 'translateY(2px)',
        marginRight: -8,
      }
      const buttonStyle = {
        display: 'inline-flex',
        alignItems: 'center',
        justifyContent: 'center',
        gap: 2,
        height: 30,
        padding: '0 6px',
        border: 0,
        borderRadius: 8,
        background: 'transparent',
        color: 'var(--dsw-alias-label-secondary)',
        font: 'inherit',
        whiteSpace: 'nowrap',
        cursor: 'pointer',
      }
      const creditStyle = {
        fontSize: 11,
        lineHeight: '16px',
        color: 'var(--dsw-alias-label-tertiary)',
        whiteSpace: 'nowrap',
        padding: '0 4px 0 0',
      }
      /**
       * 换号一闪：同款注释级配色，只改文字色，不加背景/描边。
       * 风控也上色（1.0.2）：橙黄，低于耗尽的红，高于正常的蓝 —— 三级一眼可分。
       */
      const flashStyle = flash || exhausted || routedExhausted || riskBlocked
        ? {
            color: exhausted || routedExhausted
              ? 'var(--dsw-alias-label-danger,#d9534f)'
              : riskBlocked
                ? 'var(--dsw-alias-label-warning,#b8860b)'
                : 'var(--dsw-alias-state-business-primary)',
          }
        : undefined

      /**
       * 额度占比圆环：**照抄宿主的上下文使用量圆环**（composer 里
       * `aria-label="上下文已用 36%"` 那个）：
       *
       *   <svg viewBox="0 0 14 14" width="14" height="14">
       *     <circle class="track" cx="7" cy="7" r="5.5"/>
       *     <circle class="fill" cx="7" cy="7" r="5.5"
       *             stroke-dasharray="<周长×占比> <周长>" transform="rotate(-90 7 7)"/>
       *   </svg>
       *
       * `rotate(-90 7 7)` 把起点转到 12 点方向，`dasharray` 决定顺时针占比 ——
       * 与上下文圆环完全同一套几何参数，所以看起来就是同一个控件家族。
       * r=5.5 ⇒ 周长 = 2πr ≈ 34.5575。
       */
      const RING_R = 5.5
      const RING_CIRC = 2 * Math.PI * RING_R
      const ratio = typeof shown?.usedRatio === 'number' ? shown.usedRatio : undefined
      const ring = ratio === undefined || ratio === null
        ? /** 占比未知（企业版 / 还没拉到）：只画灰圈底，不编造进度。 */
          [h('circle', {
            key: 'track',
            cx: 7,
            cy: 7,
            r: RING_R,
            fill: 'none',
            stroke: 'var(--dsw-alias-border-l2)',
            strokeWidth: 2,
          })]
        : [
            h('circle', {
              key: 'track',
              cx: 7,
              cy: 7,
              r: RING_R,
              fill: 'none',
              stroke: 'var(--dsw-alias-border-l2)',
              strokeWidth: 2,
            }),
            h('circle', {
              key: 'fill',
              cx: 7,
              cy: 7,
              r: RING_R,
              fill: 'none',
              stroke: ratio >= 0.9 ? 'var(--dsw-alias-label-danger)' : 'var(--dsw-alias-state-business-primary)',
              strokeWidth: 2,
              strokeLinecap: 'round',
              strokeDasharray: `${(RING_CIRC * Math.min(1, Math.max(0, ratio))).toFixed(3)} ${RING_CIRC.toFixed(3)}`,
              transform: 'rotate(-90 7 7)',
            }),
          ]

      const quotaRing = h(
        'svg',
        {
          viewBox: '0 0 14 14',
          width: 14,
          height: 14,
          'aria-hidden': 'true',
          style: { flex: 'none', display: 'block' },
        },
        ring,
      )

      /**
       * 弹窗显示的用量 = 徽标当前显示的那个账号（钉定 / 真实路由 / 预览三者取一）。
       * `usage` 自带 `planName` / `expiresAt`，不必再翻 accounts 条目。
       */
      const shownUsage = accountsById.find((entry) => entry.accountId === shownAccountId)?.usage ?? null

      /**
       * 点击徽标 = 开 / 关弹窗。打开时顺带拉一次 `/routing`：轮询是 2 秒一次，
       * 缓存 TTL 是 60 秒，绝大多数时候数据就是新的，这一下只是兜底。
       */
      const toggleUsage = () => {
        if (usageOpen) {
          setUsageOpen(false)
          return
        }
        /** 没有可显示的账号（空池）就不开：否则 `aria-expanded=true` 却没有弹窗。 */
        if (shown === undefined) return
        setUsageOpen(true)
        checkNow()
      }

      /**
       * Portal 到 `document.body`；拿不到 `react-dom` 时降级为卡片内渲染
       * （`position: fixed` 仍然成立，只是层级跟着卡片走）。
       */
      const usagePopover =
        !usageOpen || shown === undefined
          ? null
          : (() => {
              const panel = h(UsagePopover, {
                nickname: shown.nickname,
                /** 标题行「#序号 · 渠道」与状态点，与设置页账号卡片同一份数据。 */
                index: shown.index,
                channel: shown.channel,
                enabled: shown.enabled,
                usage: shownUsage,
                ratio: shown.usedRatio,
                /** 后端明确给出的未知原因；`usage` 有值时弹窗不读它。 */
                unknownReason: shownUsage === null ? shownQuota?.usageUnknownReason : undefined,
                busy: refreshing,
                onRefresh: checkNow,
                panelRef,
                /**
                 * `popPos` 由 effect 量出来，首帧还没有：先隐藏，避免以 `fixed`
                 * 身份闪现在视口左上角再跳到徽标上方。
                 *
                 * ⚠ 只写位置，**不写宽度**。宽度永远由 CSS 的 `max-content` 决定（跟着内容走）。
                 * 1.0.14 实机：这里曾把首帧量到的 `offsetWidth` 写死 —— 而首帧用量还没到、
                 * 显示的是「用量加载中…」，量到的是一个很窄的宽度；用量到了、文字变长，
                 * 面板却已被锁死在那个窄值上，两行说明被迫折成「GLM-」/「5.4」。
                 * ResizeObserver 也救不了：它触发后 `place()` 量到的仍是那个被锁死的宽。
                 * 不写宽度后：内容变宽 → 面板跟着变宽 → ResizeObserver 触发 → `place()`
                 * 用新宽度重算 `left`，自动贴回徽标。贴边兜底由 CSS 的 `maxWidth` 实时保证。
                 */
                style: popPos === null
                  ? { visibility: 'hidden', left: 0, top: 0 }
                  : {
                      left: popPos.left,
                      ...(popPos.placement === 'above' ? { bottom: popPos.bottom } : { top: popPos.top }),
                    },
                arrowLeft: popPos?.arrowLeft,
                label: `${shown.nickname} 用量`,
              })
              return createPortal !== null && typeof document !== 'undefined' && document.body !== undefined
                ? createPortal(panel, document.body)
              : panel
            })()

      return h(
        'span',
        { style: wrapperStyle },
        h(
          'button',
          {
            type: 'button',
            style: { ...buttonStyle, ...flashStyle },
            className: 'zsp-route',
            'data-state': state,
            ref: buttonRef,
            'data-popover': usageOpen ? 'open' : 'closed',
            'aria-expanded': usageOpen,
            'aria-haspopup': 'dialog',
            title: usageOpen ? undefined : tooltip,
            'aria-label': shown !== undefined ? `${shown.nickname}。${tooltip}` : tooltip,
            'aria-busy': refreshing,
            onClick: toggleUsage,
          },
          /** 圆环在左、账号名在右：与上下文使用量圆环同一几何与配色。 */
          quotaRing,
          h('span', { style: creditStyle }, label),
        ),
        usagePopover,
      )
    }

    /**
     * 「清除限流」结果的一句话说明（1.0.2）。
     *
     * 旧实现（以及 `act()` 的通用路径）在成功时**什么也不说** —— 用户点 ×
     * 只看到 chip 消失，不知道清了几条、清的是哪个模型，也不知道错误文案
     * 同时被清掉了。`/reset-limits` 现在回 `{ removed, clearedModels, lastErrorBefore }`，
     * 这里把它摊成一句能读的话。
     *
     * @param {{ removed?: number, clearedModels?: string[], lastErrorBefore?: string | null }} data
     * @param {string | undefined} model 点击时指定的模型（undefined = 清该账号全部）
     */
    function describeResetLimits(data, model) {
      const removed = typeof data?.removed === 'number' ? data.removed : 0
      const cleared = Array.isArray(data?.clearedModels) ? data.clearedModels : []
      /** 明确「清了哪个模型」：单模型点击时优先用请求里的那个（即使它本来就没标记）。 */
      const scope = model !== undefined && model.length > 0
        ? model
        : cleared.length > 0
          ? cleared.join('、')
          : '全部模型'
      const suffix =
        typeof data?.lastErrorBefore === 'string' && data.lastErrorBefore.length > 0
          ? `（原限流原因已清：${data.lastErrorBefore.trim().slice(0, 60)}${data.lastErrorBefore.trim().length > 60 ? '…' : ''}）`
          : ''
      if (removed === 0) return `该账号在 ${scope} 上没有限流标记（可能已自动解除）`
      return `已清除 ${removed} 条限流标记 · ${scope}${suffix}`
    }

    /**
     * 面板主体。
     *
     * 宿主以两种 view 调用（workbuddy 实证）：
     * - `view === 'summary'`：插件列表页的一行简介，返回纯文本；
     * - 其余：详情页完整面板。
     *
     * ⚠ Hooks 全部先于 summary 早退调用（React hooks 顺序约束）。
     */
    function Panel(props) {
      const [data, setData] = useState(undefined)
      const [error, setError] = useState(undefined)
      /** 一次性成功提示（清除限流之类「做完要说一声」的操作，1.0.2）。 */
      const [notice, setNotice] = useState(undefined)
      const [balances, setBalances] = useState({})
      const [busy, setBusy] = useState(false)
      const [confirmId, setConfirmId] = useState(undefined)
      const [distKeys, setDistKeys] = useState(undefined)

      /**
       * 统一刷新：summary **立即返回**账号列表（0.6.7 起不在 summary 里拉余额），
       * 对 `balance: null` 的账号逐个补拉 `/balance?id=` 懒加载 ——
       * 列表秒出，单账号余额慢/失败只影响自己那张卡，不再把整个面板挡在「加载中…」。
       */
      const load = useCallback(async () => {
        try {
          const summary = await api('/summary')
          /** 局域网开关不在 summary 的旧字段里，单独合并，避免拨盘被刷回关闭。 */
          try {
            const live = await api('/openai-gateway')
            if (summary?.openAiGateway && live?.ok === true) {
              summary.openAiGateway = {
                ...summary.openAiGateway,
                enabledInSettings: live.enabledInSettings === true,
                lan: live.lan === true,
                lanInSettings: live.lanInSettings === true,
                restartRequired: live.restartRequired === true,
              }
            }
          } catch {
            // 网关状态接口失败时保留 summary 里已有的字段。
          }
          setData(summary)
          /** 分发 key 列表（脱敏形态）单独拉（summary 不带它，见 manage-routes 注释）。 */
          void fetch(`${API}/distribution-keys`).then(async (r) => {
            const data = await r.json().catch(() => ({}))
            if (r.ok) setDistKeys(Array.isArray(data.keys) ? data.keys : [])
          }).catch(() => {})
          setError(undefined)
          const accounts = Array.isArray(summary?.accounts) ? summary.accounts : []
          const seeded = {}
          for (const item of accounts) {
            if (item.balance !== null && item.balance !== undefined) {
              seeded[item.id] = { ok: true, ...item.balance }
            } else {
              seeded[item.id] = { ok: false, error: '余额加载中…' }
            }
          }
          setBalances(seeded)
          /** 并行补拉（每账号独立 fetch，单账号失败/超时不拖累其他）。 */
          for (const item of accounts) {
            if (item.balance !== null && item.balance !== undefined) continue
            /** /balance 是 GET（id 走 query），不走 POST 版 api() 助手。 */
            void fetch(`${API}/balance?id=${encodeURIComponent(item.id)}`)
              .then(async (response) => {
                const data = await response.json().catch(() => ({}))
                if (!response.ok) throw new Error(typeof data?.error === 'string' ? data.error : `HTTP ${response.status}`)
                setBalances((prev) => ({
                  ...prev,
                  [item.id]: data?.balance !== null && data?.balance !== undefined
                    ? { ok: true, ...data.balance }
                    : { ok: false, error: '余额不可用' },
                }))
              })
              .catch((caught) => {
                setBalances((prev) => ({
                  ...prev,
                  [item.id]: { ok: false, error: caught instanceof Error ? caught.message : String(caught) },
                }))
              })
          }
        } catch (caught) {
          setError(caught instanceof Error ? caught.message : String(caught))
        }
      }, [])

      useEffect(() => {
        void load()
      }, [load])

      const act = useCallback(
        async (path, body) => {
          setBusy(true)
          try {
            await api(path, body)
            if (path === '/media-mode') for (const listener of mediaModeListeners) listener(body.mode)
            await load()
            setError(undefined)
          } catch (caught) {
            setError(caught instanceof Error ? caught.message : String(caught))
          } finally {
            setBusy(false)
          }
        },
        [load],
      )

      /**
       * 清除限流（1.0.2）：**不走 `act()`**。
       *
       * `act()` 成功时什么都不说，而用户点 × / 点风控 chip 时最想知道的是
       * 「到底清掉了什么」。`/reset-limits` 现在回
       * `{ removed, clearedModels, lastErrorBefore }`，这里把它摊成一句话放进
       * 顶部提示位（`notice`），并保留几秒后自动消失 —— 不占长期版面。
       *
       * `model` 省略 = 清该账号全部标记（风控 chip 用这个形态）。
       */
      const resetLimit = useCallback(
        async (account, model) => {
          setBusy(true)
          try {
            const data = await api('/reset-limits', {
              id: account.id,
              ...(typeof model === 'string' && model.length > 0 ? { model } : {}),
            })
            await load()
            setError(undefined)
            setNotice(`${account.nickname}：${describeResetLimits(data, model)}`)
          } catch (caught) {
            setError(caught instanceof Error ? caught.message : String(caught))
          } finally {
            setBusy(false)
          }
        },
        [load],
      )

      /** 提示自动消失（成功提示不该永久留在面板上）。 */
      useEffect(() => {
        if (notice === undefined) return undefined
        const handle = setTimeout(() => setNotice(undefined), 6000)
        return () => clearTimeout(handle)
      }, [notice])

      /** 插件列表页的摘要视图：一行文本，不发起请求。 */
      if ((props || {}).view === 'summary') {
        return '管理 ZCode 赠送免费 plan 的账号池：每账号一个模型栏位（各吃各的额度）、统一选号开关、余额与限流、面板内登录添加账号（bigmodel / z.ai）。'
      }

      const accounts = data !== undefined && Array.isArray(data.accounts) ? data.accounts : undefined
      /** 统一选号栏位当前是否显示（关掉 = 模型列表只留每账号一栏）。 */
      const unifiedVisible = data?.unifiedModelList !== false
      const mediaMode = MEDIA_MODES.includes(data?.mediaMode) ? data.mediaMode : 'lossless'

      return h(
        'section',
        { className: 'zsp-panel' },
        h('style', null, CSS),
        h(
          'div',
          { className: 'zsp-head' },
          h('h3', { className: 'zsp-title' }, '账号池管理'),
          data !== undefined
            ? h(
                'span',
                { className: 'zsp-muted' },
                `${[data.displayName ?? data.provider, `${accounts.length} 个账号`].filter(Boolean).join(' · ')}`,
              )
            : null,
          h('span', { className: 'zsp-spacer' }),
          h('button', { className: 'zsp-btn', onClick: () => void load(), disabled: busy }, '刷新'),
        ),
        /**
         * 池子总额度（0.9.3）：汇总所有账号的余额桶，置顶一行。
         * 数据来自懒加载的 balances —— 未加载完的账号不计入（下方注明）。
         */
        h(TotalQuota, { accounts, balances }),
        h('div', { className: 'zsp-row zsp-media-mode' },
          h('span', { className: 'zsp-name' }, mediaLabel('mediaMode')),
          h('select', {
            value: mediaMode,
            disabled: busy,
            'aria-label': mediaLabel('mediaMode'),
            onChange: (event) => void act('/media-mode', { mode: event?.target?.value }),
          }, MEDIA_MODES.map((mode) => h('option', { key: mode, value: mode }, mediaLabel(MEDIA_MODE_KEYS[mode])))),
        ),
        error !== undefined ? h('p', { className: 'zsp-error' }, error) : null,
        /** 成功提示（清除限流）：与红色错误分开配色，几秒后自动消失。 */
        notice !== undefined ? h('p', { className: 'zsp-muted', 'data-notice': 'true' }, `✓ ${notice}`) : null,
        data === undefined && error === undefined ? h('span', { className: 'zsp-muted' }, '加载中…') : null,
        h(AddAccountSection, { busy, onAdded: () => void load() }),
        accounts !== undefined && accounts.length === 0
          ? h('span', { className: 'zsp-muted' }, '账号池为空：用上方「添加账号」登录，或在插件目录运行 node bin/cli.mjs login。')
          : null,
        /**
         * 账号区方块：最顶一行是「统一选号」+ 贴方块右上角的开关，
         * 下面是各账号卡片 —— 面板顺序 = 模型选择器顺序。
         */
        h(
          'div',
          { className: 'zsp-group' },
          h(
            'div',
            { className: 'zsp-row zsp-unified' },
            h('span', { className: 'zsp-dot', 'data-on': unifiedVisible === true }),
            h('span', { className: 'zsp-name' }, '统一选号'),
            h(
              'span',
              { className: 'zsp-toggle-row' },
              h(Toggle, {
                checked: unifiedVisible === true,
                disabled: busy,
                onChange: (visible) => void act('/unified-list', { visible }),
              }),
            ),
          ),
          accounts !== undefined
            ? accounts.map((account) =>
                h(AccountCard, {
                  key: account.id,
                  account,
                  balance: balances[account.id],
                  busy,
                  modelListVisible: account.modelListVisible !== false,
                  onToggleModelList: (visible) => void act('/model-list-visible', { id: account.id, visible }),
                  confirmId,
                  setConfirmId,
                  onRemove: () => void act('/remove', { id: account.id }),
                  onRename: (nickname) => void act('/rename', { id: account.id, nickname }),
                  /**
                   * `model` 省略 = 清该账号全部标记（风控 chip 走这个形态）：
                   * 3012 的痕迹在 `last_error` 里、不在 `modelRateLimits` 表里，
                   * 全清才能让「点清除限流恢复」真的恢复。具体清了哪几条由后端
                   * 回在 `clearedModels` 里，这里交给 `resetLimit` 转成提示。
                   */
                  onResetLimit: (model) => void resetLimit(account, model),
                }),
              )
            : null,
        ),
        h(OpenAiGatewaySection, { gateway: data?.openAiGateway, busy, onChanged: () => void load() }),
        h(DistributionKeysSection, { keys: distKeys, accounts, busy, onChanged: () => void load() }),
        h(ClaimSection, {
          accounts,
          busy,
          onClaimed: () => load(),
          captcha: data?.captcha,
          autoClaim: data?.autoClaim,
          /**
           * 自动领取拨盘：写入宿主（持久化 settings.json）后重新拉 summary，
           * 让拨盘状态与服务端观测（seenCount）保持同源。
           */
          onToggleAutoClaim: async (enabled) => {
            try {
              await api('/auto-claim', { enabled })
            } finally {
              await load()
            }
          },
        }),
        data !== undefined && data.storeInMemory === true
          ? h(
              'span',
              { className: 'zsp-muted' },
              '⚠ 账号库当前是内存库（数据目录不可写），重启后账号会消失。',
            )
          : null,
      )
    }

    const mediaModeListeners = new Set()

    // 同一条草稿的附件增减共用选择。只有最后一张图片消失才结束本次选择。
    function bindMediaDraft({ sessionId, shell, conversation, directory }, render) {
      const blocks = conversation.blocks
      const blockStore = blocks.storeFor(sessionId)
      const lock = { reason: mediaLabel('mediaChoose') }
      let mode, modeFailed, draft, disposed = false, revision = 0, expiry
      const unlock = () => {
        if (blockStore.getSnapshot() === lock) blocks.set(sessionId, undefined)
      }
      const save = (id, value) => api('/media-choice', { sessionId, id, mode: value }, AbortSignal.timeout(8000))
      const discard = id => {
        void save(id, 'cancel').catch(error => console.warn('[zcode] media draft cleanup', error.message))
      }
      function reset() {
        clearTimeout(expiry)
        const previous = draft
        draft = undefined
        if (previous?.mode && !previous.sending) discard(previous.id)
        unlock()
      }
      function sync() {
        if (disposed) return
        const input = shell.state.getSnapshot()
        const provider = directory.store.getSnapshot()?.current?.provider
        const mine = provider === PROVIDER_PREFIX || provider?.startsWith(PROVIDER_PREFIX + '-acct-')
        const ids = input?.attachmentIds ?? []
        const hasImage = mine && ids.length && conversation.resolveDraftAttachments(ids).some(a => a.kind === 'image')
        if (!hasImage || (mode && mode !== 'ask')) {
          reset()
          render(null)
          return
        }
        draft ??= { id: crypto.randomUUID() }
        draft.sending = input.phase === 'sending' || input.phase === 'submitting'
        if (draft.mode && !draft.busy) unlock()
        else if (blockStore.getSnapshot() === undefined) blocks.set(sessionId, lock)
        if (!mode && modeFailed) return render({ retry: refresh })
        render({ ...draft, loading: !mode, choose })
      }
      function updateMode(next) {
        revision++
        mode = next
        sync()
      }
      async function refresh() {
        const seq = ++revision
        try {
          const result = await api('/media-mode', undefined, AbortSignal.timeout(8000))
          if (!MEDIA_MODES.includes(result.mode)) throw new Error('MEDIA_MODE_INVALID')
          if (!disposed && seq === revision) updateMode(result.mode)
        } catch {
          if (!disposed && seq === revision) { modeFailed = true; sync() }
        }
      }
      async function choose(value) {
        if (!draft || draft.busy || draft.sending || !mode) return
        const current = draft
        current.busy = true
        current.failed = false
        sync()
        try {
          await save(current.id, value)
          if (disposed || draft !== current) return discard(current.id)
          current.mode = value
          clearTimeout(expiry)
          expiry = setTimeout(() => {
            if (draft === current && !current.sending) {
              reset()
              sync()
            }
          }, 29 * 60_000)
        } catch {
          if (draft === current) {
            current.failed = true
            current.mode = undefined
            discard(current.id)
            current.id = crypto.randomUUID()
            void refresh()
          }
        } finally {
          current.busy = false
          if (!disposed) sync()
        }
      }
      const stops = [shell.state, directory.store, blockStore].map(store => store.subscribe(sync))
      mediaModeListeners.add(updateMode)
      sync()
      void refresh()
      return () => {
        disposed = true
        for (const stop of stops) stop()
        mediaModeListeners.delete(updateMode)
        reset()
      }
    }

    function MediaDraftControl({ sessionId, shell, conversation, directory }) {
      const [draft, render] = useState(null)
      React.useLayoutEffect(() => {
        render(null)
        if (!shell || !directory || !conversation) return
        return bindMediaDraft({ sessionId, shell, conversation, directory }, render)
      }, [sessionId, shell, conversation, directory])
      if (!draft) return null
      if (draft.retry) return h('button', { type: 'button', onClick: draft.retry }, mediaLabel('mediaRetry'))
      return h('select', {
        'aria-label': mediaLabel('mediaChoose'),
        style: {
          maxWidth: '10em', minWidth: 0, height: 28, padding: '0 4px', font: 'inherit', fontSize: 12,
          border: '1px solid var(--dsw-alias-border-l3)', borderRadius: 8,
          color: draft.mode ? 'var(--dsw-alias-label-secondary)' : 'var(--dsw-alias-label-primary)',
          background: 'var(--dsw-alias-bg-layer-2)', cursor: 'pointer',
        },
        value: draft.mode ?? '',
        disabled: draft.busy || draft.loading || draft.sending,
        onChange: event => void draft.choose(event.target.value),
      }, h('option', { disabled: true, value: '' }, mediaLabel(draft.failed ? 'mediaRetry' : 'mediaChoose')),
      MEDIA_MODES.filter(value => value !== 'ask').map(value =>
        h('option', { key: value, value }, mediaLabel(MEDIA_MODE_KEYS[value]))))
    }

    /* zcode-startplan-sidebar:begin —— 左侧栏入口（本地补丁，非上游代码） */
    /**
     * 左侧栏入口：把「账号池管理」面板同时挂成一个**全局面板**，写法照
     * agent-teams / StudyHub / archive-manager，占两个宿主**已声明**的座位：
     *
     *   · `main`（keyed）—— 左侧栏入口 id 选中的中央面板；
     *   · `sidebar.panellist`（list，由 sidebar.panel.icon 工厂声明）—— 左侧栏的全局面板图标。
     *
     * 两处的 key / id 必须一致：点图标时宿主执行 layout.selectPanel(id)，`main` 再按
     * 同一个 key 派发本页。先注册 main 再注册入口，入口永远不会指向一个没注册的 key。
     *
     * 防护：硬 inject 里不多加服务（locale 走可选作用域）。`slots.inject(owner, setup)`
     * 的 setup 由宿主的 slot 运行时调用，可能是延后的 —— 那时已经不在 apply 的调用栈上，
     * 外面再包 try 也接不住，所以每一步注册都在 setup 里面自己包 guardContribution。
     * 补丁脚本与测试：D:\\DSH\\ws\\zcode-startplan-sidebar\\。
     */
    const PAGE_ID = 'zcode-start-plan'
    /** locale 服务缺席或缺词时显示的品牌名。 */
    const PAGE_BRAND = 'ZCode Start Plan'
    /** 图标在左侧栏面板列表里的位置（升序）：排在 agent-teams 控制台（20）之后。 */
    const PAGE_ORDER = 25
    /**
     * 入口文案的 locale 命名空间。带 -sidebar 后缀是为了不撞宿主给本插件自己登记的命名空间
     * （包名 / 行 id）；键名不含点号，避开 locale 服务对带点键的查找歧义。
     * 宿主那一列是 nowrap + ellipsis，邻座是「团队 / Teams」这种短词：品牌让位给功能。
     */
    const PAGE_LOCALE = 'zcode-start-plan-sidebar'
    /** 词条键：宿主缺词时原样回这个 key（dsh-client-locale 的 translate 兜底 `?? key`），据此识别缺词。 */
    const PAGE_LABEL_KEY = 'sidebarLabel'
    const PAGE_LABELS = {
      zh: { [PAGE_LABEL_KEY]: 'ZCode 账号池', mediaMode: '多媒体处理方式', mediaOriginal: '原样', mediaOfficial: '官方策略', mediaLossless: '无损压缩', mediaLossy: '有损压缩', mediaAsk: '每次询问', mediaChoose: '选择图片处理', mediaRetry: '选择失败，请重试' },
      en: { [PAGE_LABEL_KEY]: 'ZCode accounts', mediaMode: 'Multimedia handling', mediaOriginal: 'Original', mediaOfficial: 'Official policy', mediaLossless: 'Lossless compression', mediaLossy: 'Lossy compression', mediaAsk: 'Ask every time', mediaChoose: 'Choose image handling', mediaRetry: 'Selection failed, retry' },
    }

    /**
     * 页面外壳：自己滚动（宿主把中央面板的整块高度交给 `main` 的 occupant），
     * 内容居中限宽，里面是原样的账号池管理面板。不引入任何新颜色。
     *
     * 面板的错误 / 成功提示渲染在页顶：页面一滚动，在靠下的账号卡上操作时它们会落在
     * 视口外 —— 只让**页级**的两条（section.zsp-panel 的直接子节点）吸顶，卡片内部的
     * .zsp-error 留在卡片里。底色取页面自己的底色；下方 6px 的间隙用同色实心阴影盖住，
     * 不改 margin / padding，不吸顶时版面不变。
     */
    const PAGE_CSS = `
      .zsp-page{box-sizing:border-box;height:100%;min-height:0;overflow-y:auto;display:flex;flex-direction:column;align-items:center;padding:28px clamp(24px,4vw,48px) 48px}
      .zsp-page-inner{width:100%;max-width:960px;min-width:0}
      .zsp-page .zsp-title{font-size:16px;line-height:24px}
      .zsp-page .zsp-panel>.zsp-error,.zsp-page .zsp-panel>[data-notice]{position:sticky;top:0;z-index:1;background:var(--dsw-alias-bg-base);box-shadow:0 6px 0 var(--dsw-alias-bg-base)}
    `

    /** 左侧栏图标：宿主传 size（展开 16 / 折叠 18）；描边用 currentColor，配色跟随邻座图标。 */
    function SidebarEntryIcon(props) {
      const { size = 16, active = false } = props || {}
      return h(
        'svg',
        {
          className: 'zsp-page-icon',
          width: size,
          height: size,
          viewBox: '0 0 16 16',
          fill: 'none',
          stroke: 'currentColor',
          strokeWidth: 1.5,
          strokeLinecap: 'round',
          strokeLinejoin: 'round',
          'aria-hidden': 'true',
          'data-active': active || undefined,
        },
        h('path', { d: 'M3 3h10l-10 10h10' }),
      )
    }

    /** 左侧栏入口打开的页面。不传 view ⇒ 面板走完整视图（view 为 summary 时只回一句话）。 */
    function SidebarPage() {
      return h(
        'div',
        { className: 'zsp-page' },
        h('style', null, PAGE_CSS),
        h('div', { className: 'zsp-page-inner' }, h(Panel, null)),
      )
    }

    /** 逆序、逐个、吞异常地清理（slot 运行时给的 disposer 形状不一：函数或带 dispose 的对象）。 */
    function disposeQuietly(dispose) {
      try {
        if (typeof dispose === 'function') dispose()
        else if (dispose && typeof dispose.dispose === 'function') dispose.dispose()
      } catch (error) {
        console.error('[dsh-zcode-startplan] sidebar entry dispose failed:', error)
      }
    }

    function mountSidebarEntry(ctx) {
      /**
       * 入口文案走宿主的 locale 服务。locale **不进硬 inject**，而是开一个可选作用域：
       * 服务缺席时只是文案退回品牌名，不至于让整个 bundle 挂起。
       * 作用域回调可能延后执行，所以注册时交出去的是 `() => label()` 而不是 label 本身。
       */
      let label = () => PAGE_BRAND
      guardContribution('sidebar entry locale', () =>
        ctx.inject(['locale'], (scope) => {
          scope.effect(
            () => scope.locale.register(PAGE_LOCALE, PAGE_LABELS),
            'zcode-start-plan: sidebar entry copy',
          )
          const t = scope.locale.bind(PAGE_LOCALE)
          mediaTranslate = (key) => {
            const text = t(key)
            return typeof text === 'string' && text.trim() && text !== key ? text : undefined
          }
          /** 缺词时宿主可能原样回 key（例如既非 zh 也非 en 的界面语言）—— 那就别把 key 当文案显示。 */
          label = () => {
            const text = t('sidebarLabel')
            /** 宿主缺词时原样回整个 key（dsh-client-locale：`lookup(ns,key,chain) ?? … ?? key`）。 */
            return typeof text === 'string' && text.trim().length > 0 && text !== 'sidebarLabel'
              ? text
              : PAGE_BRAND
          }
          return () => {
            label = () => PAGE_BRAND
            mediaTranslate = () => undefined
          }
        }),
      )

      guardContribution('sidebar entry', () =>
        ctx.slots.inject('main', () => {
          let disposePage
          let pageRegistered = false
          guardContribution('sidebar page', () => {
            disposePage = ctx.slots.register({ name: 'main', key: PAGE_ID }, SidebarPage)
            pageRegistered = true
          })
          /** 页面没注册上：交回空的 disposer，也不放入口（入口不能指向一个没注册的 key）。 */
          if (!pageRegistered) return NOOP_DISPOSER

          let pageDisposed = false
          const disposeEntry = guardContribution('sidebar nav', () =>
            ctx.slots.inject('sidebar.panellist', () => {
              /** 回调被宿主拖到页面拆掉之后才执行：什么都不放。 */
              if (pageDisposed) return NOOP_DISPOSER
              return (
                guardContribution('sidebar entry icon', () =>
                  ctx.slots.register(
                    {
                      name: 'sidebar.panellist',
                      id: PAGE_ID,
                      order: PAGE_ORDER,
                      label: () => label(),
                    },
                    SidebarEntryIcon,
                  ),
                ) ?? NOOP_DISPOSER
              )
            }),
          )

          return () => {
            pageDisposed = true
            disposeQuietly(disposeEntry)
            disposeQuietly(disposePage)
          }
        }),
      )
    }
    /* zcode-startplan-sidebar:end */

    return {
      /**
       * ⚠ 只有**必须**的服务才进硬 inject：硬 inject 里缺一个，整个 fiber 挂起、
       * 面板一起消失。`modelDirectories` 刻意不进这里 —— 它由下面的
       * `ctx.inject([...])` 延迟注入（workbuddy 同款），缺了只是徽标不出现。
       */
      inject: ['slots'],
      apply(ctx) {
        ctx.slots.inject(SLOT, () =>
          /** key = 包名：宿主只在 dsh-zcode-startplan 的详情页派发本条目。 */
          ctx.slots.register({ name: SLOT, key: BUNDLE_KEY }, Panel),
        )
        /* zcode-startplan-sidebar:begin —— 左侧栏入口：全局面板 + 左侧栏图标，见 mountSidebarEntry。 */
        guardContribution('sidebar entry', () => mountSidebarEntry(ctx))
        /* zcode-startplan-sidebar:end */
        guardContribution('media draft selector', () =>
          ctx.inject(['conversation', 'sessions', 'modelDirectories', 'remote', 'remote.session'], scope =>
            scope.slots.inject(ROUTE_SLOT, () => scope.slots.register({
              name: ROUTE_SLOT,
              id: 'zcode-start-plan-media-draft',
              order: 9,
              inject: sessionId => {
                try {
                  const binding = scope.sessions.binding(sessionId)
                  if (!binding) return {}
                  const conversation = scope.conversation
                  return { sessionId, conversation, shell: conversation.input.for(binding.ctx),
                    directory: scope.modelDirectories.directoryFor(sessionId) }
                } catch (error) {
                  console.error('[zcode] media draft unavailable', error)
                  return {}
                }
              },
            }, MediaDraftControl) ?? NOOP_DISPOSER),
          ),
        )
        /**
         * 模型栏旁的「当前使用账号」（1.0.0）。
         *
         * 照 workbuddy 的写法，**两层防护**：
         * 1. `ctx.inject(['modelDirectories'])` —— 服务缺席时整块跳过，
         *    不影响配置页（放硬 inject 里缺了就整个插件挂起）；
         * 2. 每次贡献都包在 `guardContribution` 里 —— 任何一次注册抛错都降级成
         *    一条 console.error，绝不冒泡进 loader 把整个 bundle 的 apply 打断。
         *
         * ⚠ 座位必须是 `conversation.input.right`（composer 注册表里**已声明**的
         * list 槽，紧挨 `conversation.input.model`）。绝不可换成模型座的 `.label`
         * 子座位：它只被 renderSlot() 调用、没有任何包声明，向它注册会抛错。
         */
        /**
         * ⚠ `remote` / `remote.session` 必须一起声明，否则**运行时必炸**：
         *
         * `modelDirectories.directoryFor()` 内部要用 `sessions`/`remote`/
         * `remote.session`（它自己的 `static inject`）。宿主 ctx 是沙箱 façade，
         * 只挂**本 fiber 声明过**的服务，所以调用 `directoryFor` 时会在
         * Proxy 上抛 `cannot get property "remote.session" without inject`
         * —— 而且这个错误发生在 `inject` props 回调里，表现为徽标永不出现。
         *
         * 这里不是多余的：声明的是「我不亲自用 remote，但被我调用的服务要用」。
         */
        ctx.inject(['modelDirectories', 'remote', 'remote.session'], (scope) => {
          guardContribution('model route badge', () =>
            scope.slots.inject(ROUTE_SLOT, () =>
              guardContribution(
                'model route badge',
                () =>
                  scope.slots.register(
                    {
                      name: ROUTE_SLOT,
                      /** 与 workbuddy 的 10 同序：落在模型座左侧，两者并排。 */
                      id: 'zcode-start-plan-route',
                      order: 10,
                      /**
                       * ⚠ 这个回调**每渲染一次就调一次**（宿主拿 props 用），
                       * 必须自己吞掉所有异常：`directoryFor` 在会话作用域尚未
                       * 建好 / 子代理会话 / 被销毁的会话上都会抛，抛一次就整块
                       * 渲染崩掉 —— 徽标永远不出现。返回 `{}` 让组件自己隐藏。
                       */
                      inject: (sessionId) => {
                        try {
                          const directory = scope.modelDirectories?.directoryFor(sessionId)
                          return directory === undefined ? {} : { directory }
                        } catch (error) {
                          console.error(
                            '[dsh-zcode-startplan] model directory lookup failed:',
                            error,
                          )
                          return {}
                        }
                      },
                    },
                    ModelRouteBadge,
                  ) ?? NOOP_DISPOSER,
              ),
            ),
          )
        })
      },
    }
  },
})
