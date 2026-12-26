/**
 * 左侧栏入口（本地补丁，补丁脚本 patch-sidebar-entry.mjs）的**行为级**测试。
 *
 * 做法：把 client.js 里的补丁声明块（从 begin 标记到原来的 `return {` 之前）原样取出来，
 * 配一个**记录调用**的假 ctx 跑 mountSidebarEntry，断言：
 *   ① apply 里挂了入口，且排在配置页注册之后；硬 inject 仍然只有 slots；
 *   ② `main` 的 key 与入口 id 同源，先 main 后入口，文案经宿主 locale 解析且短到不会被截断；
 *   ③ `main` 注册失败 ⇒ 异常不冒泡、入口不出现（入口永不指向没注册的 key）；
 *   ④ 入口座位不可用 ⇒ 静默降级，页面仍在；
 *   ⑤ locale 服务缺席 / 缺词 ⇒ 文案退回品牌名；
 *   ⑥ disposer 逆序清理：先入口、后页面；
 *   ⑦ SidebarPage 在可滚动的居中外壳里渲染完整 Panel（不传 view），页级提示吸顶；
 *   ⑧ SidebarEntryIcon 是 currentColor 线条图标、aria-hidden、跟随宿主的 size / active；
 *   ⑨ inject 回调**延后**执行时（那时已不在任何 guard 的 try 里）注册抛错同样不冒泡、
 *      照常交回 disposer —— 不依赖宿主是同步还是延后调用回调；
 *   ⑩ 页面已经拆掉以后才轮到入口的回调：什么都不放（不留指向空 key 的入口）。
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

const SOURCE = readFileSync(new URL('../client.js', import.meta.url), 'utf8').replace(/\r\n/g, '\n')

const BEGIN = '/* zcode-startplan-sidebar:begin'
/** 补丁块插在 Panel 之后、原来的 `return {` 之前 —— 这里就是它的结尾锚点。 */
const BLOCK_END = '    return {\n      /**\n       * ⚠ 只有**必须**的服务才进硬 inject'

/** 补丁声明块（原样）：常量 + SidebarEntryIcon / SidebarPage / mountSidebarEntry。 */
const BLOCK = (() => {
  const start = SOURCE.indexOf(BEGIN)
  assert.ok(start > 0, 'client.js 里没有左侧栏入口补丁块 —— 先跑 patch-sidebar-entry.mjs')
  const end = SOURCE.indexOf(BLOCK_END)
  assert.ok(end > start, '找不到补丁块的结尾（原来的 return {）')
  return SOURCE.slice(start, end)
})()

/** 从源码里按名字抠出一个函数（括号配平，同 client-panel.test.mjs 的做法）。 */
function extractFunction(name) {
  const match = new RegExp(`function ${name}\\s*\\(`).exec(SOURCE)
  assert.notEqual(match, null, `client.js 里找不到 function ${name}`)
  const start = match.index
  let depth = 0
  let i = SOURCE.indexOf('{', start)
  for (; i < SOURCE.length; i += 1) {
    if (SOURCE[i] === '{') depth += 1
    else if (SOURCE[i] === '}') {
      depth -= 1
      if (depth === 0) break
    }
  }
  return SOURCE.slice(start, i + 1)
}

/** 只记树的假 React：补丁块里的两个组件都不用 hooks。 */
const treeReact = {
  createElement: (type, props, ...children) => ({
    type,
    props: props ?? {},
    children: children
      .flat(2)
      .filter((child) => child !== null && child !== undefined && child !== false),
  }),
}

/** 只有 M / h / v / l（相对）指令的路径的顶点包围盒。 */
function pathBox(d) {
  let x = 0
  let y = 0
  const box = { minX: Infinity, minY: Infinity, maxX: -Infinity, maxY: -Infinity }
  for (const [, command, args] of d.matchAll(/([Mhvl])\s*([-0-9. ]+)/g)) {
    const [a, b] = args.trim().split(/[\s,]+/).map(Number)
    if (command === 'M') {
      x = a
      y = b
    } else if (command === 'h') {
      x += a
    } else if (command === 'v') {
      y += a
    } else {
      x += a
      y += b
    }
    box.minX = Math.min(box.minX, x)
    box.minY = Math.min(box.minY, y)
    box.maxX = Math.max(box.maxX, x)
    box.maxY = Math.max(box.maxY, y)
  }
  return box
}

/**
 * 把真实的 guardContribution + 补丁块拼成一个可执行模块；Panel 用桩（它不是本测试的主题）。
 * NOOP_DISPOSER 与 client.js 里的同名常量同义（降级时交回的空 disposer）。
 */
function build() {
  const code = `
    const h = React.createElement
    const NOOP_DISPOSER = () => {}
    ${extractFunction('guardContribution')}
    function Panel(props) {
      return h('section', { className: 'zsp-panel-stub', 'data-view': props && props.view })
    }
    ${BLOCK}
    return { mountSidebarEntry, SidebarEntryIcon, SidebarPage, Panel, PAGE_ID, PAGE_ORDER, PAGE_CSS, PAGE_LABELS, PAGE_LOCALE }
  `
  return new Function('React', 'console', code)(treeReact, { error() {} })
}

/**
 * 记录调用的假 ctx。
 * fail：让某一次 inject / register 抛错；withLocale=false：模拟宿主没有 locale 服务；
 * echoKey：模拟宿主对缺失的词条原样回 key（既非 zh 也非 en 的界面语言）；
 * defer：这些座位的 inject **不立刻**执行回调，而是记进 pending 由测试自己挑时机调用
 *        （模拟宿主把回调留到座位可用时再执行 —— 那时已不在任何 guard 的 try 里）。
 * raw：inject(owner, setup) 里 setup 返回的原始 disposer，供逆序清理断言。
 */
function makeCtx({ fail = {}, withLocale = true, echoKey = false, defer = [] } = {}) {
  const calls = []
  const raw = {}
  const pending = {}
  const boom = (key) => {
    if (fail[key]) throw new Error(`boom ${key}`)
  }
  const ctx = {
    slots: {
      inject(owner, setup) {
        calls.push(['inject', owner])
        boom(`inject:${owner}`)
        if (defer.includes(owner)) {
          pending[owner] = setup
          return () => {}
        }
        const dispose = setup()
        raw[`inject:${owner}`] = dispose
        return typeof dispose === 'function' ? () => dispose() : dispose
      },
      register(desc) {
        calls.push(['register', desc.name, desc])
        boom(`register:${desc.name}`)
        return () => calls.push(['dispose', `register:${desc.name}`])
      },
    },
    inject(deps, setup) {
      calls.push(['scope', deps])
      if (!withLocale) return () => {}
      const scope = {
        effect: (exec) => exec(),
        locale: {
          register: (ns, dict) => {
            calls.push(['locale.register', ns, dict])
            return () => {}
          },
          bind: (ns) => (key) => (echoKey ? key : `zh:${ns}.${key}`),
        },
      }
      return setup(scope)
    },
  }
  return { ctx, calls, raw, pending }
}

/** 入口那一条注册描述；没有入口时为 undefined（好几条用例要断言「入口不存在」）。 */
const navRegistration = (calls) =>
  (calls.find(([kind, name]) => kind === 'register' && name === 'sidebar.panellist') || [])[2]

const mainRegistrations = (calls) =>
  calls.filter(([kind, name]) => kind === 'register' && name === 'main')

const disposeOrder = (calls) =>
  calls.filter(([kind]) => kind === 'dispose').map(([, name]) => name)

test('SidebarEntry · apply：入口挂在配置页注册之后，硬 inject 仍然只有 slots', () => {
  const call = SOURCE.indexOf("guardContribution('sidebar entry', () => mountSidebarEntry(ctx))")
  assert.ok(call > 0, 'apply 里没有调用 mountSidebarEntry')
  const config = SOURCE.indexOf('ctx.slots.register({ name: SLOT, key: BUNDLE_KEY }, Panel)')
  assert.ok(config > 0 && config < call, 'mountSidebarEntry 必须排在配置页注册之后')

  const injectLine = /inject:\s*\[([^\]]*)\]/.exec(SOURCE)
  assert.notEqual(injectLine, null, '找不到 apply 返回的 inject 声明')
  /** 捕获组是方括号**里面**的内容：`['slots']` 捕到的是 `'slots'`。 */
  assert.equal(injectLine[1].replace(/\s+/g, ''), "'slots'", '硬 inject 不变')
})

test('SidebarEntry · 注册：main 的 key 与入口 id 同源，先 main 后入口，文案经 locale 解析', () => {
  const mod = build()
  const { ctx, calls } = makeCtx()
  mod.mountSidebarEntry(ctx)

  const seq = calls
    .filter(([kind]) => kind === 'inject' || kind === 'register')
    .map(([kind, name]) => `${kind}:${name}`)
  assert.deepEqual(seq, [
    'inject:main',
    'register:main',
    'inject:sidebar.panellist',
    'register:sidebar.panellist',
  ])

  const main = calls.find(([kind, name]) => kind === 'register' && name === 'main')[2]
  const nav = navRegistration(calls)
  assert.equal(mod.PAGE_ID, 'zcode-start-plan')
  assert.deepEqual(Object.keys(main), ['name', 'key'])
  assert.equal(main.key, mod.PAGE_ID, 'main 的 key')
  assert.equal(nav.id, mod.PAGE_ID, '入口 id 必须与 main 的 key 相同，否则点图标开不了页面')
  assert.equal(nav.order, mod.PAGE_ORDER)
  assert.equal(typeof nav.label, 'function')
  assert.equal(nav.label(), `zh:${mod.PAGE_LOCALE}.sidebarLabel`, '文案经宿主 locale 解析')
  assert.ok(
    /** 假 ctx 记的是 ['locale.register', 命名空间, 词条] —— 命名空间在第二个位置。 */
    calls.some(([kind, ns]) => kind === 'locale.register' && ns === mod.PAGE_LOCALE),
    '应向 locale 服务注册同一个命名空间',
  )
  /** 不撞宿主给本插件自己登记的命名空间（包名 / 行 id）。 */
  assert.notEqual(mod.PAGE_LOCALE, mod.PAGE_ID, 'locale 命名空间不能与插件行 id 同名')
  assert.notEqual(mod.PAGE_LOCALE, 'dsh-zcode-startplan', 'locale 命名空间不能与包名同名')

  /**
   * 宿主这一列是 nowrap + ellipsis：文案放不下会被截成「ZCode Start Plan acco…」，
   * 邻座是「插件 / Plugins」「团队 / Teams」这种短词 —— 品牌让位给功能。
   */
  for (const [locale, text] of Object.entries(mod.PAGE_LABELS)) {
    assert.equal(typeof text.sidebarLabel, 'string', `${locale} 缺 sidebarLabel`)
    assert.ok(text.sidebarLabel.trim().length > 0, `${locale} 的 sidebarLabel 不能为空`)
    assert.ok(text.sidebarLabel.length <= 16, `${locale} 的入口文案太长（${text.sidebarLabel.length}）：会被宿主截断`)
  }
})

test('SidebarEntry · 降级：main 注册抛错 ⇒ 异常不冒泡、入口不出现', () => {
  const mod = build()
  const { ctx, calls } = makeCtx({ fail: { 'register:main': true } })
  assert.doesNotThrow(() => mod.mountSidebarEntry(ctx))
  assert.equal(navRegistration(calls), undefined, '入口不能指向一个没注册的 main key')
})

test('SidebarEntry · 降级：入口座位不可用 ⇒ 静默降级，页面仍在', () => {
  const mod = build()
  const { ctx, calls } = makeCtx({ fail: { 'inject:sidebar.panellist': true } })
  assert.doesNotThrow(() => mod.mountSidebarEntry(ctx))
  assert.equal(mainRegistrations(calls).length, 1)
})

test('SidebarEntry · 延后：main 的回调在 guard 之外执行时注册抛错 ⇒ 不冒泡、交回 disposer、不放入口', () => {
  const mod = build()
  const { ctx, calls, pending } = makeCtx({ fail: { 'register:main': true }, defer: ['main'] })
  mod.mountSidebarEntry(ctx)
  assert.equal(typeof pending.main, 'function', '前提：main 的 inject 回调被延后了')

  let dispose
  assert.doesNotThrow(() => {
    dispose = pending.main()
  }, '回调不在任何 guardContribution 的 try 里，异常会冒进宿主的 slot 运行时')
  assert.equal(typeof dispose, 'function', 'inject 回调必须交回 disposer（降级时是空的）')
  assert.equal(navRegistration(calls), undefined, '页面没注册上就不放入口：入口永远不指向一个没注册的 main key')
})

test('SidebarEntry · 延后：入口的回调在 guard 之外执行时注册抛错 ⇒ 页面与它的 disposer 不受影响', () => {
  const mod = build()
  const { ctx, calls, raw, pending } = makeCtx({
    fail: { 'register:sidebar.panellist': true },
    defer: ['sidebar.panellist'],
  })
  mod.mountSidebarEntry(ctx)
  assert.equal(typeof pending['sidebar.panellist'], 'function', '前提：入口的 inject 回调被延后了')

  let dispose
  assert.doesNotThrow(() => {
    dispose = pending['sidebar.panellist']()
  })
  assert.equal(typeof dispose, 'function', '入口的 inject 回调也必须交回 disposer')
  assert.equal(mainRegistrations(calls).length, 1, '页面仍在')
  assert.equal(disposeOrder(calls).length, 0)
  assert.doesNotThrow(() => raw['inject:main'](), '页面的 disposer 仍然可用')
  assert.deepEqual(disposeOrder(calls), ['register:main'])
})

test('SidebarEntry · 延后：页面已拆掉才轮到入口的回调 ⇒ 什么都不放、不留悬空入口', () => {
  const mod = build()
  const { ctx, calls, raw, pending } = makeCtx({ defer: ['sidebar.panellist'] })
  mod.mountSidebarEntry(ctx)
  assert.equal(typeof pending['sidebar.panellist'], 'function', '前提：入口的 inject 回调被延后了')

  raw['inject:main']()
  let dispose
  assert.doesNotThrow(() => {
    dispose = pending['sidebar.panellist']()
  })
  assert.equal(typeof dispose, 'function')
  assert.equal(navRegistration(calls), undefined, '页面都拆了，不能再放入口')
  assert.deepEqual(disposeOrder(calls), ['register:main'])
})

test('SidebarEntry · 降级：locale 服务缺席 ⇒ 文案退回品牌名', () => {
  const mod = build()
  const { ctx, calls } = makeCtx({ withLocale: false })
  mod.mountSidebarEntry(ctx)
  assert.equal(navRegistration(calls).label(), 'ZCode Start Plan')
})

test('SidebarEntry · 降级：locale 缺词（宿主原样回 key）⇒ 文案退回品牌名，不把 key 当文案显示', () => {
  const mod = build()
  const { ctx, calls } = makeCtx({ echoKey: true })
  mod.mountSidebarEntry(ctx)
  assert.equal(navRegistration(calls).label(), 'ZCode Start Plan')
})

test('SidebarEntry · 清理：disposer 逆序执行（先入口、后页面）', () => {
  const mod = build()
  const { ctx, calls, raw } = makeCtx()
  mod.mountSidebarEntry(ctx)
  assert.equal(typeof raw['inject:main'], 'function', 'main 的 inject 回调必须返回 disposer')
  assert.equal(disposeOrder(calls).length, 0)
  raw['inject:main']()
  assert.deepEqual(disposeOrder(calls), ['register:sidebar.panellist', 'register:main'])
})

test('SidebarEntry · SidebarPage：可滚动、居中限宽的外壳里渲染完整 Panel（不传 view），页级提示吸顶', () => {
  const mod = build()
  const page = mod.SidebarPage()
  assert.equal(page.type, 'div')
  assert.equal(page.props.className, 'zsp-page')
  assert.match(mod.PAGE_CSS, /\.zsp-page\{[^}]*height:100%/, '占满中央面板高度')
  assert.match(mod.PAGE_CSS, /\.zsp-page\{[^}]*overflow-y:auto/, '页面自己滚动')
  assert.match(mod.PAGE_CSS, /\.zsp-page\{[^}]*align-items:center/, '内容居中')
  assert.match(mod.PAGE_CSS, /\.zsp-page-inner\{[^}]*max-width:\d+px/, '内容限宽')

  const style = page.children.find((child) => child.type === 'style')
  assert.equal(style.children[0], mod.PAGE_CSS, '样式随页面一起挂载')
  const inner = page.children.find((child) => child.props.className === 'zsp-page-inner')
  assert.ok(inner, '缺 .zsp-page-inner')
  /** 组件是闭包里的函数：按引用比（build() 交出的是同一个 Panel 桩），不是函数名字符串。 */
  const panel = inner.children.find((child) => child && child.type === mod.Panel)
  assert.ok(panel, '页面里必须渲染 Panel')
  assert.equal(panel.props.view, undefined, '不能传 view —— 传了 summary 面板只会回一句话')

  /**
   * 面板的错误 / 成功提示渲染在页顶（client.js 的 Panel：`section.zsp-panel` 的直接子节点）。
   * 页面自己滚动以后，在靠下的账号卡上操作时提示会落在视口外 —— 让这两条吸顶。
   * 只吸**页级**的（直接子节点）：卡片内部的 .zsp-error 留在卡片里。
   */
  const sticky = /\.zsp-page \.zsp-panel>\.zsp-error,\.zsp-page \.zsp-panel>\[data-notice\]\{([^}]*)\}/.exec(
    mod.PAGE_CSS,
  )
  assert.ok(sticky, '缺页级提示的吸顶规则')
  assert.match(sticky[1], /position:sticky/, '页级的错误 / 成功提示必须吸顶')
  assert.match(sticky[1], /top:0\b/, '吸在页面顶部')
  assert.match(sticky[1], /background:var\(--dsw-alias-[\w-]+\)/, '吸顶后要盖住底下的文字：不透明的主题底色')
  assert.doesNotMatch(mod.PAGE_CSS, /\.zsp-page \.zsp-error/, '不能让卡片内部的错误也吸顶')

  /** 整页的标题比插件卡片里的大一号；全部只用主题 token。 */
  assert.match(mod.PAGE_CSS, /\.zsp-page \.zsp-title\{[^}]*font-size:\d+px/, '页标题')
  assert.doesNotMatch(mod.PAGE_CSS, /#[0-9a-fA-F]{3,8}\b|rgba?\(|hsla?\(/, '不能有硬编码颜色')
})

test('SidebarEntry · SidebarEntryIcon：currentColor 线条图标、aria-hidden、跟随 size / active', () => {
  const mod = build()
  const icon = mod.SidebarEntryIcon({ size: 20, active: true })
  assert.equal(icon.type, 'svg')
  assert.equal(icon.props.width, 20)
  assert.equal(icon.props.height, 20)
  assert.equal(icon.props.viewBox, '0 0 16 16')
  assert.equal(icon.props.stroke, 'currentColor', '配色跟随宿主的图标按钮')
  assert.equal(icon.props.fill, 'none')
  assert.equal(icon.props['aria-hidden'], 'true', '装饰图标，可访问名由宿主按钮的 label 提供')
  assert.equal(icon.props['data-active'], true)

  const path = icon.children.find((child) => child.type === 'path')
  assert.ok(path, '缺 path')
  /** 字形要占满 16 格里的 10 格（邻座图标 10–12 格），折叠态 18px 下才看得清。 */
  const box = pathBox(path.props.d)
  assert.ok(box.maxX - box.minX >= 10, `字形太窄：${path.props.d}`)
  assert.ok(box.maxY - box.minY >= 10, `字形太矮：${path.props.d}`)
  /** 描边 1.5（圆头再各出 0.75）：顶点离画布边至少 1 格，不会被裁。 */
  assert.ok(
    box.minX >= 1 && box.minY >= 1 && box.maxX <= 15 && box.maxY <= 15,
    `字形出界：${path.props.d}`,
  )

  const fallback = mod.SidebarEntryIcon()
  assert.equal(fallback.props.width, 16)
  assert.equal(fallback.props.height, 16)
  assert.equal(fallback.props['data-active'], undefined)
})
