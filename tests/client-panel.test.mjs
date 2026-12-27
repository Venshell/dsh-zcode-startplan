/**
 * client.js 面板的**结构级**测试。
 *
 * client.js 是宿主注入 `React` 的浏览器 bundle（不 import react），
 * 所以这里塞一个**最小 createElement 实现**，把渲染结果摊成可断言的树：
 * 只关心「有没有那条进度条 / 条纹标记对不对 / 底部那句时间在不在」。
 *
 * 覆盖 0.4.7 的需求：未生效额度与已生效额度**同形状一条进度条**，
 * 区别只在 `data-pending` 与底部「X 起可用」。
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

/**
 * 极简 h()：只认 type / props / children，够断言用。
 *
 * ⚠ hooks 是**带计数**的桩：同一组件在两次渲染里调用的 hook 数不一致时抛错
 * （复刻 React 的「Rendered fewer hooks than expected」）。0.5.0 的
 * ClaimSection 把 useCallback 放在早退之后，账号非空时多调一个 → 整个面板白屏。
 */
function makeReact() {
  const h = (type, props, ...children) => ({
    type,
    props: props ?? {},
    children: children.flat().filter((child) => child !== null && child !== undefined && child !== false),
  })
  /** 当前组件的 hook 计数（渲染前由 render() 重置）。 */
  let hookCount = 0
  let expectedHookCount
  const tick = () => {
    hookCount += 1
  }
  return {
    createElement: h,
    Fragment: Symbol('Fragment'),
    useState: (initial) => {
      tick()
      return [typeof initial === 'function' ? initial() : initial, () => {}]
    },
    useEffect: () => tick(),
    useRef: (initial) => {
      tick()
      return { current: initial }
    },
    useCallback: (fn) => {
      tick()
      return fn
    },
    __hooks: {
      begin: (expected) => {
        expectedHookCount = expected
        hookCount = 0
      },
      end: () => {
        if (expectedHookCount !== undefined && hookCount !== expectedHookCount) {
          throw new Error(`渲染之间 hook 数量变化：${expectedHookCount} → ${hookCount}（React 会抛 Rendered fewer hooks than expected）`)
        }
       expectedHookCount = hookCount
       return hookCount
     },
   },
 }
}

/**
 * 把 client.js 当作工厂函数求值。它导出 `(ctx) => …`，内部用闭包里的
 * `React`；这里用一个假的 React 与环境把面板组件取出来。
 */
const SOURCE = readFileSync(new URL('../client.js', import.meta.url), 'utf8')

/** 全局共享的假 React（buildPanel 与 resolve 用同一份 Fragment 符号）。 */
const FakeReact = makeReact()

/**
 * 带状态的假 React：useState 真存值，重渲染时读到更新后的值。
 *
 * 只为两步交互（如删除确认）的行为级测试服务 —— 默认桩的 setState 是 no-op，
 * 「点了删除 → 出现确认按钮」这种跨渲染的状态变化模拟不出来。
 * ⚠ state 槽按 hook 序号全局共享，单组件树内使用（跨组件会串位）。
 */
function makeStatefulReact() {
  const h = (type, props, ...children) => ({
    type,
    props: props ?? {},
    children: children.flat().filter((child) => child !== null && child !== undefined && child !== false),
  })
  let hookCount = 0
  let expectedHookCount
  const slots = []
  /** useEffect 收集队列（测试用 __effects.flush() 执行）。 */
  let effectQueue = []
  return {
    createElement: h,
    Fragment: Symbol('Fragment'),
    useState: (initial) => {
      const i = hookCount
      hookCount += 1
      if (slots[i] === undefined) slots[i] = { value: typeof initial === 'function' ? initial() : initial }
      return [
        slots[i].value,
        (next) => {
          slots[i].value = typeof next === 'function' ? next(slots[i].value) : next
        },
      ]
    },
    useEffect: (effect, deps) => {
      const i = hookCount
      hookCount += 1
      /**
       * 真执行，且**按 deps**（与 React 一致）：deps 没变不重跑；重跑前先跑上一轮
       * cleanup（= 摘监听）。effect 本体推迟到 flush()，模拟「提交后才跑 effect」。
       */
      if (slots[i] === undefined) slots[i] = { value: null }
      effectQueue.push({ i, effect, deps })
    },
    useRef: (initial) => {
      const i = hookCount
      hookCount += 1
      /** ref 对象必须跨 render 稳定：否则 `ref.current = node` 存不下来。 */
      if (slots[i] === undefined) slots[i] = { value: { current: initial } }
      return slots[i].value
    },
    useCallback: (fn) => {
      hookCount += 1
      return fn
    },
    __hooks: {
      begin: (expected) => {
        expectedHookCount = expected
        hookCount = 0
      },
      end: () => {
        if (expectedHookCount !== undefined && hookCount !== expectedHookCount) {
          throw new Error(`渲染之间 hook 数量变化：${expectedHookCount} → ${hookCount}（React 会抛 Rendered fewer hooks than expected）`)
        }
        expectedHookCount = hookCount
        return hookCount
      },
    },
    __effects: {
      /**
       * 「提交」：跑自上次 render 以来收集的 effect（deps 变化的才跑），不返回值 ——
       * cleanup 留在 slot 里，下一次 deps 变化或 unmount 时自动跑。
       */
      flush: () => {
        const run = effectQueue
        effectQueue = []
        for (const { i, effect, deps } of run) {
          const slot = slots[i]
          const prev = slot.value
          if (prev !== null && deps !== undefined && sameDeps(prev.deps, deps)) continue
          if (prev?.cleanup) prev.cleanup()
          const cleanup = effect()
          slot.value = { deps, cleanup: typeof cleanup === 'function' ? cleanup : null }
        }
      },
      reset: () => {
        effectQueue = []
      },
    },
  }
}

const sameDeps = (a, b) => a !== undefined && b !== undefined && a.length === b.length && a.every((v, i) => Object.is(v, b[i]))

/**
 * 从源码里抠出一个函数定义（按名 + 括号配平）。
 *
 * 不能用 `function NAME(props)` 定位：辅助函数签名各异
 * （`formatReset(resetAt)` / `QuotaMeter(props)`），统一按名字找。
 */
function extractFunction(name) {
  const pattern = new RegExp(`function ${name}\\s*\\(`)
  const match = pattern.exec(SOURCE)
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

/**
 * 从源码里抠出 `const CSS = \`...\`` 这段模板字符串的**原文**（1.0.14 弹窗用）。
 *
 * 弹窗 `UsagePopover` 现在自己注入同一份 `CSS`（Portal 出了设置页那棵树，class 在、
 * 规则够不着）。harness 是把函数逐个抠出来 eval 的，常量不会自动跟过去 —— 这里按名
 * 取**真实的那一份**，而不是在测试里手抄：手抄的副本迟早与源码漂移，测试就成了
 * 「两份手抄互相相等」的空转。
 */
function extractCssTemplate() {
  const match = /const CSS = `([\s\S]*?)\n\s*`\n/.exec(SOURCE)
  assert.notEqual(match, null, 'client.js 里找不到 const CSS = `…`')
  return match[1]
}

/** 把抽出来的组件 + 依赖函数拼成一个可执行模块。 */
function buildPanel() {
  const helpers = ['formatReset', 'formatEffective', 'autoClaimSeenNote', 'formatPendingUnits', 'formatRemaining', 'formatTokens', 'channelLabel'].map(extractFunction).join('\n')
  const quota = extractFunction('QuotaMeter')
  const card = extractFunction('AccountCard')
  const claimSection = extractFunction('ClaimSection')
  const totalQuota = extractFunction('TotalQuota')
  const distKeys = extractFunction('DistributionKeysSection')
  /**
   * 桩件：NicknameEdit / Toggle / api 用最简实现替代（它们的渲染不是本测试的主题），
   * `h`/`Fragment` 从 fake React 取。
   * `fetch` 可由测试注入（默认抛错，防止测试意外打真端点）。
   */
  const code = `
    const h = React.createElement
    const Fragment = React.Fragment
    const { useState, useCallback, useEffect } = React
    const API = '/api/zcode-start-plan'
    const api = async () => ({ ok: true, plans: [] })
    function NicknameEdit(props) { return h('span', null, props.nickname) }
    function Toggle() { return h('input', { type: 'checkbox' }) }
    ${helpers}
    ${quota}
    ${card}
    ${claimSection}
    ${totalQuota}
    ${distKeys}
    return { AccountCard, QuotaMeter, ClaimSection, TotalQuota, DistributionKeysSection, formatEffective, formatPendingUnits, formatRemaining, formatTokens }
  `
  // eslint-disable-next-line no-new-func
  const mod = new Function('React', code)(FakeReact)
  /** 组件闭包绑死了构建时的 React —— 状态化渲染必须**用它自己的 React 重建模块**。 */
  const buildModuleWith = (react) => new Function('React', code)(react)
  return {
    ...mod,
    React: FakeReact,
    render: (node) => resolve(node, FakeReact),
    /**
     * 状态化渲染：返回「用同一个带 useState 的 React 重渲染」的帮手（两步交互用）。
     * ⚠ 组件闭包绑死构建时的 React，所以这里用状态化 React **重新构建**一份模块
     * （组件源码相同，仅 React 实例不同）；state 槽存在该 React 内，跨 renderOnce 保持。
     */
    renderStateful: (makeNode) => {
      const react = makeStatefulReact()
      const statefulMod = buildModuleWith(react)
      /** makeNode 引用的组件也必须来自 statefulMod，否则又是 FakeReact 版组件。 */
      const node = makeNode(statefulMod)
      const renderOnce = () => resolve(node, react)
      return { renderOnce, react }
    },
  }
}

/** 在渲染树里找所有 className 含 needle 的节点。 */
function findAll(node, predicate, out = []) {
  if (node === null || typeof node !== 'object') return out
  if (predicate(node)) out.push(node)
  for (const child of node.children ?? []) findAll(child, predicate, out)
  return out
}

/**
 * 展开树里的函数组件（`h(QuotaMeter, props)` 的 type 是函数）。
 * 不做 memo / hooks 状态，但**校验 hook 数量**：同一个组件先后渲染时
 * hook 数必须一致，否则就是 React 层面的白屏 bug。
 */
function resolve(node, React, seen = new Map()) {
  if (node === null || typeof node !== 'object') return node
  if (typeof node.type === 'function') {
    const name = node.type.name || 'anonymous'
    React.__hooks.begin(seen.has(name) ? seen.get(name) : undefined)
    let rendered
    try {
      rendered = node.type(node.props)
    } finally {
      seen.set(name, React.__hooks.end())
    }
    return resolve(rendered, React, seen)
  }
  return { ...node, children: node.children.map((child) => resolve(child, React, seen)) }
}

const textOf = (node) =>
  node === null || node === undefined
    ? ''
    : typeof node === 'string' || typeof node === 'number'
      ? String(node)
      : (node.children ?? []).map(textOf).join('')

const baseAccount = {
  id: 'acc-1',
  index: 1,
  nickname: 'ACC_B',
  enabled: true,
  channel: 'zai',
  modelRateLimits: {},
}

test('AccountCard: 已生效额度只有一条实色进度条', () => {
  const panel = buildPanel()
  const tree = panel.render(panel.AccountCard({
    account: baseAccount,
    balance: { ok: true, enterprise: false, remaining: 7_876_044, total: 8_000_000, planName: 'GLM-5.3' },
    modelListVisible: true,
  }))
  const bars = findAll(tree, (node) => node.props?.className === 'zsp-bar')
  assert.equal(bars.length, 1, '已生效时应有一条进度条')
  assert.notEqual(bars[0].props['data-pending'], true, '已生效的条不能打 pending 标记')
  const text = textOf(tree)
  assert.match(text, /剩余 7,876,044\/8,000,000/)
  assert.match(text, /GLM-5\.3/)
})

test('AccountCard: 未生效额度与已生效额度同形状，底部标启用时间', () => {
  const panel = buildPanel()
  const effectiveAt = Date.now() + 2 * 60 * 60 * 1000
  const tree = panel.render(panel.AccountCard({
    account: baseAccount,
    balance: {
      ok: true,
      enterprise: false,
      remaining: 0,
      total: 0,
      planName: null,
      pending: [{ planId: 'zcode-v3-start-plan-nt-1026', showName: 'GLM-5.3-Flash', grantUnits: 300_000_000, effectiveAt }],
    },
    modelListVisible: true,
  }))
  const bars = findAll(tree, (node) => node.props?.className === 'zsp-bar')
  assert.equal(bars.length, 2, '已生效 1 条 + 未生效 1 条')
  assert.notEqual(bars[0].props['data-pending'], true, '第一条是已生效的')
  assert.equal(bars[1].props['data-pending'], true, '第二条是未生效的（条纹）')
  /** 未生效那条必须是满格：还没开始消耗。 */
  const fill = bars[1].children[0]
  assert.equal(fill.props.style.width, '100%')

  const text = textOf(tree)
  assert.match(text, /起可用/, '进度条底部要写启用时间')
  assert.match(text, /GLM-5\.3-Flash 3亿 tokens/, '要标出是哪一份额度')
  /** 时间文案应出现在条下方的 caption 里，而不是标题行。 */
  const captions = findAll(tree, (node) => node.props?.className?.includes('zsp-meter-caption'))
  assert.equal(captions.length, 2, '每条进度条各一句 caption')
  assert.match(textOf(captions[1]), /起可用/)
})

test('AccountCard: 多个未生效额度各一条进度条（按到点时间顺序）', () => {
  const panel = buildPanel()
  const now = Date.now()
  const tree = panel.render(panel.AccountCard({
    account: baseAccount,
    balance: {
      ok: true,
      enterprise: false,
      remaining: 0,
      total: 0,
      planName: null,
      pending: [
        { planId: 'a', showName: 'GLM-5.3-Flash', grantUnits: 100_000_000, effectiveAt: now + 3_600_000 },
        { planId: 'b', showName: 'GLM-5.3', grantUnits: 50_000_000, effectiveAt: now + 7_200_000 },
      ],
    },
    modelListVisible: true,
  }))
  const pendingBars = findAll(tree, (node) => node.props?.className === 'zsp-bar' && node.props['data-pending'] === true)
  assert.equal(pendingBars.length, 2)
})

test('QuotaMeter: 缺 total 的额度按 0% 画（不是满格），未生效固定 100%', () => {
  const panel = buildPanel()
  const unknown = panel.QuotaMeter({ remaining: undefined, total: undefined })
  assert.equal(unknown.children[0].children[0].props.style.width, '0%')
  const pending = panel.QuotaMeter({ pending: true, effectiveAt: Date.now() + 1000 })
  assert.equal(pending.children[0].children[0].props.style.width, '100%')
})

test('AccountCard: 企业版与错误态不画进度条', () => {
  const panel = buildPanel()
  const enterprise = panel.render(panel.AccountCard({ account: baseAccount, balance: { ok: true, enterprise: true }, modelListVisible: true }))
  assert.equal(findAll(enterprise, (n) => n.props?.className === 'zsp-bar').length, 0)
  const failed = panel.render(panel.AccountCard({ account: baseAccount, balance: { ok: false, error: '余额不可用' }, modelListVisible: true }))
  assert.equal(findAll(failed, (n) => n.props?.className === 'zsp-bar').length, 0)
  assert.match(textOf(failed), /余额不可用/)
})

test('formatEffective: 今天只给时刻，跨天带日期', () => {
  const panel = buildPanel()
  const { formatEffective } = panel
  const today = new Date()
  const laterToday = new Date(today.getFullYear(), today.getMonth(), today.getDate(), 23, 0).getTime()
  assert.equal(formatEffective(laterToday), '23:00')
  const nextWeek = new Date(today.getFullYear(), today.getMonth(), today.getDate() + 7, 9, 30).getTime()
  assert.match(formatEffective(nextWeek), /\d+\/\d+/)
})

test('formatRemaining: 分钟 / 小时 / 天 / 已过期 四档', () => {
  const panel = buildPanel()
  const { formatRemaining } = panel
  const now = Date.now()
  assert.equal(formatRemaining(now + 12 * 60_000, now), '12 分钟后')
  assert.equal(formatRemaining(now + 3 * 3_600_000, now), '3 小时后')
  assert.equal(formatRemaining(now + 90 * 60_000, now), '1 小时 30 分后')
  assert.equal(formatRemaining(now + 2 * 86_400_000, now), '2 天后')
  assert.equal(formatRemaining(now + 30_000, now), '不到 1 分钟')
  assert.equal(formatRemaining(now - 1000, now), '已过期')
  assert.equal(formatRemaining(0, now), '', '没有到期时间时返回空串，不能出现 1970')
  assert.equal(formatRemaining(undefined, now), '')
})

test('QuotaMeter: caption 同时给出剩余、计划名与到期时间', () => {
  const panel = buildPanel()
  const expiresAt = Date.now() + 3 * 3_600_000 // 3 小时后
  const tree = panel.QuotaMeter({ remaining: 7_876_044, total: 8_000_000, planName: 'GLM-5.3', expiresAt })
  const text = textOf(tree.children[1])
  assert.match(text, /剩余 7,876,044\/8,000,000/)
  assert.match(text, /GLM-5\.3/)
  assert.match(text, /到期/)
  /**
   * ⚠ 不要写死「3 小时后」：`expiresAt` 与渲染时刻之间会因毫秒误差落到
   * 「2 小时 59 分后」，断言就随开机时刻飘（本用例曾因此间歇性失败）。
   */
  assert.match(text, /[23] 小时(?: \d+ 分)?后/, '相对时间（约 3 小时后，容忍分钟级抖动）')
})

test('QuotaMeter: 未生效额度同时给"何时起可用"与"何时到期"', () => {
  const panel = buildPanel()
  const effectiveAt = Date.now() + 60 * 60_000
  const expiresAt = Date.now() + 2 * 86_400_000
  const tree = panel.QuotaMeter({ pending: true, effectiveAt, expiresAt, planName: 'GLM-5.3-Flash' })
  const text = textOf(tree.children[1])
  assert.match(text, /起可用/)
  assert.match(text, /到期/)
})

test('QuotaMeter: 没有 gives 到期信息时不留下 undefined', () => {
  const panel = buildPanel()
  const tree = panel.QuotaMeter({ remaining: 10, total: 10, planName: 'X' })
  const text = textOf(tree.children[1])
  assert.doesNotMatch(text, /undefined/)
  assert.doesNotMatch(text, /NaN/)
  assert.doesNotMatch(text, /1970/)
})

/**
 * ⚠ 白屏回归闸（0.5.0 实际事故）。
 *
 * ClaimSection 曾把 `useCallback` 放在 `return null` 早退之后：
 * 账号为空走早退 → 少调一个 hook；非空 → 多调一个。React 抛
 * 「Rendered fewer hooks than expected」，**整个插件面板白屏**。
 *
 * 本用例用**带计数的 hooks 桩**渲染 ClaimSection 两次（空账号池 / 有账号），
 * 两次 hook 数不一致就抛错。
 */
test('ClaimSection: 空账号池与有账号两次渲染，hook 数量必须一致', () => {
  const panel = buildPanel()
  /** 先渲染空池（走早退）。 */
  const empty = panel.render(panel.ClaimSection({ accounts: [], busy: false, captcha: { reachable: false } }))
  assert.equal(empty, null, '空池时不渲染任何内容')

  /** 再渲染有账号（不应因 hooks 数量变化而抛错）。 */
  const filled = panel.render(
    panel.ClaimSection({
      accounts: [{ id: 'a1', index: 1, nickname: 'ACC', enabled: true }],
      busy: false,
      captcha: { reachable: false, debugPort: 9229, reason: '连不上调试端口' },
    }),
  )
  assert.notEqual(filled, null)
  const text = textOf(filled)
  assert.match(text, /赠送额度/)
  /** captcha 不可用 → 必须给出「开调试端口重启」按钮，而不是让人手抄 param。 */
  const buttons = findAll(filled, (node) => node.type === 'button').map(textOf)
  assert.ok(buttons.includes('开调试端口重启'), `应出现重启按钮，实际：${buttons.join(' / ')}`)
})

test('ClaimSection: captcha 可用时不显示重启按钮', () => {
  const panel = buildPanel()
  const tree = panel.render(
    panel.ClaimSection({
      accounts: [{ id: 'a1', index: 1, nickname: 'ACC', enabled: true }],
      busy: false,
      captcha: { reachable: true, debugPort: 9229 },
    }),
  )
  const buttons = findAll(tree, (node) => node.type === 'button').map(textOf)
  assert.ok(!buttons.includes('以调试模式重启'), '载体已就绪就不该再提示重启')
  assert.match(textOf(tree), /探测/, '0.6.0 文案：探测自动填 plan_id')
})

test('ClaimSection: 默认关闭时拨盘说明「探测自动、领取手动」', () => {
  const panel = buildPanel()
  const tree = panel.render(
    panel.ClaimSection({
      accounts: [{ id: 'a1', index: 1, nickname: 'ACC', enabled: true }],
      busy: false,
      captcha: { reachable: true },
      autoClaim: { enabled: false },
    }),
  )
  const text = textOf(tree)
  /** 「自动领取」是拨盘的 aria-label（不渲染成可见文字），可见文本是这句说明。 */
  assert.match(text, /自动领取已关闭：探测仍然自动/, '关闭时说明探测仍自动、领取手动')
  /** 测试桩把 Toggle 替换成裸 input，所以按 type=checkbox 找拨盘。 */
  const toggles = findAll(tree, (node) => node.type === 'input' && node.props?.type === 'checkbox')
  assert.equal(toggles.length, 1, '要有自动领取拨盘')
})

test('ClaimSection: 自动领取开启时显示已开启与已记录数', () => {
  const panel = buildPanel()
  const tree = panel.render(
    panel.ClaimSection({
      accounts: [{ id: 'a1', index: 1, nickname: 'ACC', enabled: true }],
      busy: false,
      captcha: { reachable: true },
      autoClaim: { enabled: true, seenCount: 3 },
    }),
  )
  const text = textOf(tree)
  assert.match(text, /已开启/)
  assert.match(text, /已记录 3 个/, '把 seenCount 透出，用户能看出「不会重复领」')
  assert.match(text, /不会重复领/)
})

test('ClaimSection: 1004 冷却不算「不会重复领」', () => {
  const panel = buildPanel()
  const mixed = panel.render(
    panel.ClaimSection({
      accounts: [{ id: 'a1', index: 1, nickname: 'ACC', enabled: true }],
      busy: false,
      captcha: { reachable: true },
      autoClaim: { enabled: true, seenCount: 3, terminalCount: 2, cooldownCount: 1 },
    }),
  )
  const mixedText = textOf(mixed)
  assert.match(mixedText, /已记录 2 个不再重试/)
  assert.match(mixedText, /1 个冷却中到期再试/)
  assert.doesNotMatch(mixedText, /不会重复领/)

  const onlyCooling = panel.render(
    panel.ClaimSection({
      accounts: [{ id: 'a1', index: 1, nickname: 'ACC', enabled: true }],
      busy: false,
      captcha: { reachable: true },
      autoClaim: { enabled: true, seenCount: 1, cooldownCount: 1 },
    }),
  )
  const coolingText = textOf(onlyCooling)
  assert.match(coolingText, /1 个冷却中，到期再试/)
  assert.doesNotMatch(coolingText, /不会重复领/)
})

test('ClaimSection 源码：展开时自动探测（useEffect + /claimable），探测零成本', () => {
  const claimSectionSrc = extractFunction('ClaimSection')
  assert.match(claimSectionSrc, /useEffect\(/, '展开即自动探测（不需要用户点按钮）')
  assert.match(claimSectionSrc, /\/claimable/, '探测走官方发现端点')
  assert.match(claimSectionSrc, /onToggleAutoClaim/, '拨盘要能把开关写回宿主')
})

test('ClaimSection 源码：重启只给指引，不再替用户执行', () => {
  const claimSectionSrc = extractFunction('ClaimSection')
  /** 0.6.6：杀进程重启被 AV 判毒，且脚本会被宿主 Job Object 连带杀死 → 只给命令。 */
  assert.doesNotMatch(claimSectionSrc, /confirmRestart/, '不应再有杀进程式二次确认（端点已只返回命令）')
  assert.match(claimSectionSrc, /data\?\.\s*command/, '展示服务端返回的启动命令')
  assert.match(claimSectionSrc, /Note/, '展示说明（普通重启 / 带端口）')
  assert.match(claimSectionSrc, /restart\('plain'\)/, '普通重启指引（不带端口）')
  assert.match(claimSectionSrc, /restart\('debug'\)/, '带端口重启指引')
})

/**
 * ⚠ 2026-11-02：启动命令必须**贴着**它对应的提示行。
 *
 * 旧实现把命令块挂在整组最底部（拨盘下方），而「连不上调试端口」这行字在顶部：
 * 用户要复制的东西在几百像素之外，还得自己判断「底部这条是哪一份指引」。
 * 另外 `__restart` 是单一槽位，普通/带端口两份指引会互相顶替。
 */
test('ClaimSection：带端口命令紧贴提示行，且与普通重启指引分槽互不顶替', () => {
  const src = extractFunction('ClaimSection')
  assert.ok(src.indexOf('restartGuide(') > 0, '要有统一的命令块渲染器 restartGuide(slot)')
  assert.ok(src.includes('__restartDebug'), '带端口一份')
  assert.match(src, /restartGuide\('__restartPlain'\)/, '普通重启一份')
  assert.doesNotMatch(src, /state\.__restart(?![DP])/, '不应再读写单一的 __restart 槽（会互相顶替）')
})

/** 把渲染树摊成文本序列（按渲染顺序），用来断言「谁在谁旁边」。 */
function flattenText(node) {
  if (node === null || node === undefined || typeof node === 'boolean') return []
  if (typeof node === 'string' || typeof node === 'number') return [String(node)]
  return (node.children ?? []).flatMap(flattenText)
}

test('ClaimSection：未点按钮时不展示任何启动命令（命令是点出来的，不是默认刷屏）', () => {
  const panel = buildPanel()
  const tree = panel.render(
    panel.ClaimSection({
      accounts: [{ id: 'a1', index: 1, nickname: 'ACC', enabled: true }],
      busy: false,
      captcha: { reachable: false, debugPort: 9229, reason: '连不上调试端口' },
    }),
  )
  const sequence = flattenText(tree)
  assert.ok(sequence.some((t) => t.includes('连不上宿主调试端口')), '载体不可用要有一句提示，写清端口')
  assert.ok(!sequence.some((t) => t.includes('--remote-debugging-port')), '未点按钮不该出现命令块')
  assert.ok(
    sequence.some((t) => t.includes('127.0.0.1:9229')),
    '提示句要写出探测的是哪个端口（用户据此判断改哪个环境变量）',
  )
})

test('ClaimSection：载入带端口指引后，命令紧跟在提示句下方', () => {
  const panel = buildPanel()
  /** 用一个能把 __restartDebug 预置进去的渲染：直接渲染 restartGuide 的产物形状。 */
  const src = extractFunction('ClaimSection')
  /** 提示行同一容器内紧跟命令块（源码级断言，避免依赖状态注入的复杂度）。 */
  const hintIdx = src.indexOf('连不上宿主调试端口')
  const guideIdx = src.indexOf("restartGuide('__restartDebug')", hintIdx)
  assert.ok(hintIdx > 0 && guideIdx > hintIdx, '带端口命令必须排在提示句之后')
  /** 命令块与提示句之间不能隔出别的行组件（h('div', {className:'zsp-row'}…)）。 */
  const between = src.slice(hintIdx, guideIdx)
  assert.doesNotMatch(between, /className: 'zsp-row'/, '中间不能插入新的行容器')
  /** 拨盘必须在命令块之后（说明命令没被挪到组底部）。 */
  const toggleIdx = src.indexOf('h(Toggle, {', guideIdx)
  assert.ok(toggleIdx > guideIdx, '命令块整体在拨盘之前')
})

/**
 * ⚠ 0.6.4：「重载插件」与「开调试端口」是两件事。
 * 旧文案写成「以调试模式重启」，暗示普通模式不能重启 —— 这是错的：
 * 不带端口重启同样让插件生效，只是 captcha 领不了。
 */
test('ClaimSection 源码：普通重启不带端口，调试端口只是可选姿势', () => {
  const claimSectionSrc = extractFunction('ClaimSection')
  /** ⚠ 只查字符串字面量：注释里会提到旧文案（讲清为什么改），不算违规。 */
  assert.doesNotMatch(claimSectionSrc, /'以调试模式重启'|"以调试模式重启"/, '不该再暗示「普通模式不能重启」')
  assert.match(claimSectionSrc, /restart\('plain'\)/, '提供普通重启（不带端口）')
  assert.match(claimSectionSrc, /restart\('debug'\)/, '提供带端口重启')
  assert.match(claimSectionSrc, /debugPort !== undefined/, '普通重启不得传 debugPort')
})

test('ClaimSection 源码：自动领取「说明在左、开关在右」', () => {
  const claimSectionSrc = extractFunction('ClaimSection')
  const textIdx = claimSectionSrc.indexOf('自动领取已')
  const toggleIdx = claimSectionSrc.indexOf('h(Toggle, {', textIdx)
  assert.ok(textIdx > 0, '要有自动领取说明文案')
  assert.ok(toggleIdx > textIdx, '开关必须排在说明文本之后（否则与上方按钮列错位）')
})

/**
 * ⚠ 2026-10-28 语义变更：面板不再「先查 preview 再显示领取按钮」。
 *
 * 实证：官方客户端全天 0 次调用 `/billing/preview`，点击时直接调 claim。
 * 我们照抄了源码里存在但从未被使用的方法 → preview 恒空 → 按钮永不出现。
 *
 * 新形态：**探测按钮自动填 plan_id + 直接领取**，「有没有名额」由服务端裁决。
 * 0.6.0 起探测走官方 marketing/touch 发现端点（与 /billing/preview 无关），
 * 「不 preview」的约束仍成立：没有任何路径再引用 /billing/preview。
 * 本用例锁住这个形态，防止有人把它改回「查 preview 列表」。
 */
test('ClaimSection: 展开后给输入框与领取按钮，不再依赖 preview 列表', () => {
  const panel = buildPanel()
  /** 先渲染一次（触发 open 的初始态）。 */
  panel.render(panel.ClaimSection({ accounts: [{ id: 'a1', index: 1, nickname: 'ACC', enabled: true }], busy: false, captcha: { reachable: true } }))

  /**
   * 直接构造展开态：fake React 的 useState 是静态的（不支持 setState 触发重渲染），
   * 所以这里验证**闭合态**没有把旧文案带回来，并单独验证组件源码不含 preview 依赖。
   */
  const collapsed = panel.render(panel.ClaimSection({ accounts: [{ id: 'a1', index: 1, nickname: 'ACC', enabled: true }], busy: false, captcha: { reachable: true } }))
  const text = textOf(collapsed)
  /** 旧 UI 的「查看可领取」话术必须消失。 */
  assert.doesNotMatch(text, /查看可领取/, '不该再有"查看可领取"（它依赖恒空的 preview）')
  assert.doesNotMatch(text, /暂无可领取的活动/, '不该再显示"暂无可领取"')
  /** 新话术要在。 */
  assert.match(text, /自动探测/, '探测是自动的（展开即探）')
})

/**
 * ⚠ 契约：**不保留手工输入 plan_id 的组件**。
 *
 * 有过三个版本的反复：先「查 preview 列表 → 有才领」，再「填 plan_id 直接领」，
 * 现在「自动探测 → 直接领」。手输路径只会让人填错或填过期 id，白烧一次 captcha；
 * 探测零成本且权威，所以输入框与「探测」按钮一起移除，plan_id 只读展示。
 */
test('ClaimSection: 没有手工输入 plan_id 的输入框，也没有探测按钮', () => {
  const claimSectionSrc = extractFunction('ClaimSection')
  assert.doesNotMatch(claimSectionSrc, /placeholder/, '不该有占位提示的输入框')
  assert.doesNotMatch(claimSectionSrc, /onChange:\s*\(event\)\s*=>\s*patch\([^)]*planId/, '不该有改 planId 的输入')
  assert.doesNotMatch(claimSectionSrc, /'探测'/, '探测按钮已移除：展开即自动探测')
  /** plan_id 改由探测结果驱动，只读展示。 */
  assert.match(claimSectionSrc, /zsp-plan-id/, 'plan_id 只读展示')
})

test('ClaimSection 源码：探测走 /claimable（marketing/touch），领取直接 /claim，绝无 preview', () => {
  const claimSectionSrc = extractFunction('ClaimSection')
  assert.match(claimSectionSrc, /\/claimable/, '探测调 /claimable（官方 marketing/touch，零 captcha）')
  assert.match(claimSectionSrc, /\/claim/, '必须直接走 /claim')
  assert.match(claimSectionSrc, /planId/, '必须按 planId 领取')
  /** /billing/preview 是死端点：客户端源码任何地方都不许再引用。 */
  assert.doesNotMatch(claimSectionSrc, /billing\/preview/, 'preview 恒空，官方客户端也不调它')
})

test('AccountCard: 多个额度桶逐桶画条（每桶带自己的到期时间）', () => {
  const panel = buildPanel()
  const now = Date.now()
  const tree = panel.render(panel.AccountCard({
    account: baseAccount,
    balance: {
      ok: true,
      remaining: 1300, total: 3000,
      buckets: [
        { planId: 'soon', showName: '早到期包', remaining: 800, total: 2000, expiresAt: now + 3 * 86_400_000 },
        { planId: 'late', showName: '晚到期包', remaining: 500, total: 1000, expiresAt: now + 7 * 86_400_000 },
      ],
    },
    modelListVisible: true,
  }))
  const bars = findAll(tree, (node) => node.props?.className === 'zsp-bar')
  assert.equal(bars.length, 2, '两个桶 = 两条进度条')
  const text = textOf(tree)
  assert.match(text, /早到期包/, '桶名')
  assert.match(text, /晚到期包/, '桶名')
  assert.match(text, /剩余 800\/2,000/, '第一桶自己的数值（800 不满千位不加逗号；2000 加）')
  assert.match(text, /剩余 500\/1,000/, '第二桶自己的数值（500 不满千位不加逗号；1000 加）')
})

test('AccountCard: 单桶时走汇总条（不重复画）', () => {
  const panel = buildPanel()
  const tree = panel.render(panel.AccountCard({
    account: baseAccount,
    balance: { ok: true, remaining: 100, total: 200, buckets: [{ planId: 'p', showName: 'GLM', remaining: 100, total: 200, expiresAt: Date.now() + 3600_000 }] },
    modelListVisible: true,
  }))
  const bars = findAll(tree, (node) => node.props?.className === 'zsp-bar')
  assert.equal(bars.length, 1, '单桶 = 一条')
})

test('AccountCard: 0.7.0 移除「使用」按钮（统一选号按到期时间取号，置顶已无意义）', () => {
  const src = extractFunction('AccountCard')
  assert.doesNotMatch(src, /'使用'/, '「使用」按钮已移除：expiry 模式下置顶不决定取号顺序')
  assert.doesNotMatch(src, /使用中/, '不再有「使用中」态')
  /** 快过期的先用 —— 面板不再提供手动置顶入口。 */
  assert.doesNotMatch(src, /onUse/, 'onUse 链路应一并移除')
})

/**
 * 1.0.1：限流 chip 自带清除按钮（×）。此前「清除限流」只存在于 CLI
 * （`node bin/cli.mjs reset`）——用户报「哪里有按钮」，因为它根本不在 UI 里。
 */
test('AccountCard: 限流 chip 带 × 清除按钮，点击调 /reset-limits（带 id+model）', () => {
  const panel = buildPanel()
  const calls = []
  const tree = panel.render(panel.AccountCard({
    account: { ...baseAccount, modelRateLimits: { 'GLM-5.3-Flash': Date.now() + 3600_000 } },
    modelListVisible: true,
    onResetLimit: (model) => calls.push(model),
  }))
  const chips = findAll(tree, (node) => node.props?.className === 'zsp-chip' && node.props['data-limited'] === 'true')
  assert.equal(chips.length, 1, '一条限流 chip')
  const buttons = findAll(chips[0], (node) => node.props?.className === 'zsp-chip-x')
  assert.equal(buttons.length, 1, 'chip 内有一个 × 按钮')
  assert.equal(buttons[0].props['aria-label'], '清除 GLM-5.3-Flash 的限流标记')
  buttons[0].props.onClick()
  assert.deepEqual(calls, ['GLM-5.3-Flash'], '点击把该模型 id 报给 onResetLimit')
})

test('AccountCard: 无限流时不渲染 × 按钮', () => {
  const panel = buildPanel()
  const tree = panel.render(panel.AccountCard({
    account: baseAccount,
    modelListVisible: true,
    onResetLimit: () => {},
  }))
  assert.equal(findAll(tree, (node) => node.props?.className === 'zsp-chip-x').length, 0)
})

test('TotalQuota: 汇总各账号余额桶、按到期日分层、跳过未加载账号', () => {
  const panel = buildPanel()
  const now = Date.now()
  const tree = panel.render(panel.TotalQuota({
    accounts: [{ id: 'a' }, { id: 'b' }, { id: 'c' }],
    balances: {
      a: { ok: true, buckets: [
        { remaining: 300_000_000, total: 500_000_000, expiresAt: now + 86_400_000 },
        { remaining: 3_000_000, total: 3_000_000, expiresAt: now + 3_600_000 },
      ] },
      b: { ok: true, buckets: [{ remaining: 297_000_000, total: 300_000_000, expiresAt: now + 86_400_000 }] },
      /** c 未加载（懒加载中）→ 不计入。 */
      c: { ok: false, error: '余额加载中…' },
    },
  }))
  const text = textOf(tree)
  assert.match(text, /总额度/, '标题行')
  assert.match(text, /2\/3 个账号已加载/, 'c 未加载要注明（6 亿 / 8.03 亿 只算 a+b）')
  assert.match(text, /300万 \/ 300万/, '分层小计出现（b 的桶，formatTokens 万级）')
  /** 两条分层（到期日不同：明天 与 1 小时后）。 */
  const bars = findAll(tree, (n) => n.props?.className === 'zsp-bar')
  assert.equal(bars.length, 2, '两个到期日 = 两条分层进度条')
})

test('TotalQuota: 未生效（pending）额度也计入总额度，但单独分层、不并进「现在可用」', () => {
  const panel = buildPanel()
  const now = Date.now()
  const tree = panel.render(panel.TotalQuota({
    accounts: [{ id: 'a' }, { id: 'b' }],
    balances: {
      a: { ok: true, remaining: 300_000_000, total: 300_000_000, buckets: [
        { remaining: 300_000_000, total: 300_000_000, expiresAt: now + 3_600_000 },
      ] },
      b: {
        ok: true,
        buckets: [{ remaining: 0, total: 0, expiresAt: now + 3_600_000 }],
        pending: [
          { planId: 'p1', showName: 'GLM-5.3-Flash', grantUnits: 300_000_000, effectiveAt: now + 86_400_000, expiresAt: now + 7 * 86_400_000 },
        ],
      },
    },
  }))
  const text = textOf(tree)
  /** 分母 = 3 亿（已生效）+ 3 亿（待生效）；分子仍是此刻能花的 3 亿。 */
  assert.match(text, /3亿 \/ 6亿 tokens/, '待生效额度进分母')
  assert.match(text, /其中待生效 3亿/, '标题行标出待生效份额')
  assert.match(text, /3亿 tokens 待生效/, '待生效单独一行')
  assert.match(text, /起可用/, '待生效行要写生效时间')
  /** 分条：1 条实色（已生效分层）+ 1 条条纹（待生效分层），不能合并成一条。 */
  const bars = findAll(tree, (n) => n.props?.className === 'zsp-bar')
  assert.equal(bars.length, 2, '已生效与待生效各一条，不合并')
  assert.equal(bars.filter((n) => n.props?.['data-pending'] === true).length, 1, '待生效那条带条纹标记')
})

test('TotalQuota: 只有未生效额度（余额桶为空）也要显示总额度', () => {
  const panel = buildPanel()
  const now = Date.now()
  const tree = panel.render(panel.TotalQuota({
    accounts: [{ id: 'a' }],
    balances: { a: { ok: true, buckets: [], pending: [{ grantUnits: 500_000_000, effectiveAt: now + 3_600_000 }] } },
  }))
  assert.notEqual(tree, null, '余额为 0 但有待生效额度时要渲染')
  assert.match(textOf(tree), /0 \/ 5亿 tokens/, '分子 0、分母含待生效')
})

test('TotalQuota: 全部未加载 / 无账号时不渲染', () => {
  const panel = buildPanel()
  assert.equal(panel.TotalQuota({ accounts: [], balances: {} }), null)
  assert.equal(panel.render(panel.TotalQuota({ accounts: [{ id: 'a' }], balances: { a: { ok: false, error: 'x' } } })), null)
})

/**
 * ⚠ 0.9.6 的真实 bug（面板「删除没用」）：
 *
 * 0.9.6 把 CRUD 定位改成稳定 `id`（服务端按 `body.id` 找，token 不再下发），
 * 调用点都改成了 `op(key.id, …)`，但 `op()` 的序列化键名**还是 `token`** ——
 * 发出的 body 里没有 `id` 键 ⇒ 服务端永远 400「需要 id」⇒ 删除/禁用/限额调节
 * 全部失效，且 `op()` catch 后静默，按钮看起来就是「没反应」。
 *
 * 本用例就是当时的缺口：面板测试从没断言过「组件发出的请求体」与服务端的
 * 契约。这里用真 fetch 桩捕获请求体，并**用服务端同款判据**（按 `body.id`
 * 定位）验证删除真正生效；失败必须出现错误行而不是静默。
 */
test('DistributionKeysSection: op() 按 body.id 定位（服务端契约），两步删除生效；失败显示错误行', async () => {
  const calls = []
  const keyRow = {
    id: 'dk_test01',
    name: '给台式机',
    quotaTotal: 5_000_000,
    accountId: null,
    enabled: true,
    createdAt: 0,
    usage: { inputTokens: 0, outputTokens: 0, requests: 0 },
    remaining: 5_000_000,
  }
  let deleted = false
  /** ⚠ 保存/还原原值：本仓库 runner 单进程跑全部测试，直接置 undefined 会毒化后续文件。 */
  const originalFetch = globalThis.fetch
  globalThis.fetch = async (_url, init) => {
    const body = JSON.parse(init.body)
    calls.push({ url: String(_url), body })
    /** 服务端同款判据：按 body.id 定位（manage-routes distKeysHandler）。 */
    const found = body.id === keyRow.id
    if (new URLSearchParams(String(_url).split('?')[1]).get('op') === 'delete') {
      if (found) deleted = true
      return new Response(JSON.stringify(found ? { ok: true } : { ok: false, error: '分发 key 不存在' }), { status: found ? 200 : 404 })
    }
    return new Response(JSON.stringify({ ok: true }), { status: 200 })
  }
  try {
    const panel = buildPanel()
    let changed = 0
    /**
     * 带状态的重渲染：两步删除需要「武装后确认按钮真的出现」。
     * ⚠ 必须包装成**元素节点**（type=函数）再交给 resolve —— 直接调用组件的话
     * resolve 走不到「函数组件」分支，hook 计数不会归零，第二次渲染会读到
     * 全新初始化的 state 槽（武装值凭空丢失，假阴性）。
     */
    const makeNode = (statefulMod) => ({
      type: statefulMod.DistributionKeysSection,
      props: { keys: [keyRow], accounts: [], busy: false, onChanged: async () => { changed += 1 } },
      children: [],
    })
    const { renderOnce } = panel.renderStateful(makeNode)
    const findDelete = (tree) => findAll(tree, (n) => n.props?.['data-danger'] === true)[0]
    const findConfirm = (tree) => findAll(tree, (n) => textOf(n).includes('确认删除？')).at(-1)
    let tree = renderOnce()
    const firstDelete = findDelete(tree)
    assert.notEqual(firstDelete, undefined, '每张卡有删除按钮（data-danger）')
    await firstDelete.props.onClick()
    await new Promise((resolve) => setImmediate(resolve))
    assert.equal(deleted, false, '第一步只武装，绝不发删除请求（防误触）')
    assert.equal(changed, 0, '武装不刷新列表')
    /** 武装后重渲染：确认按钮出现，点它才真删。 */
    tree = renderOnce()
    const confirmButton = findConfirm(tree)
    assert.notEqual(confirmButton, undefined, '武装后出现「确认删除？」按钮')
    await confirmButton.props.onClick()
    await new Promise((resolve) => setImmediate(resolve))
    assert.equal(deleted, true, '服务端按 body.id 找到了该 key —— 删除真正生效')
    assert.equal(changed, 1, '成功后刷新列表')
    assert.deepEqual(
      calls.map((c) => Object.keys(c.body).sort()),
      [['id']],
      '请求体必须带 id 键（0.9.6 前发的键名是 token，服务端读不到）',
    )
  } finally {
    globalThis.fetch = originalFetch
  }

  /** 失败路径：服务端 404 ⇒ op() 必须把错误交给 setOpError（渲染错误行），不许静默。 */
  globalThis.fetch = async () => new Response(JSON.stringify({ ok: false, error: '分发 key 不存在' }), { status: 404 })
  try {
    const panel = buildPanel()
    const tree = panel.render(panel.DistributionKeysSection({ keys: [keyRow], accounts: [], busy: false, onChanged: async () => {} }))
    const deleteButton = findAll(tree, (n) => n.props?.['data-danger'] === true)[0]
    /** 桩 React 的 setState 是 no-op（不重渲染），这里只验证调用不抛。 */
    await deleteButton.props.onClick()
  } finally {
    globalThis.fetch = originalFetch
  }
  const src = extractFunction('DistributionKeysSection')
  assert.match(src, /分发 key 操作失败/, 'op 失败必须渲染错误行（不许 catch 后静默）')
  assert.match(src, /body: JSON\.stringify\(\{ id, \.\.\.body \}\)/, '序列化键名必须是 id（服务端按 body.id 定位）')
  assert.match(src, /setOpError\(/, '失败必须进 state（0.9.6 的事故形态：catch 后什么都不做）')
})

/** 0.9.8 重构的形态闸：卡片化 / 用量条 / 一次性 token 卡 / 折叠表单 / 限额预设。 */
test('DistributionKeysSection: 现代 API key 管理形态（卡片 + 用量条 + token 强调卡 + 两步删除）', () => {
  const panel = buildPanel()
  const keyRow = {
    id: 'dk_test02',
    name: '给台式机',
    quotaTotal: 5_000_000,
    accountId: null,
    enabled: true,
    createdAt: new Date('2026-10-31T00:00:00Z').getTime(),
    usage: { inputTokens: 4_800_000, outputTokens: 100_000, requests: 12 },
    remaining: 100_000,
  }
  const originalFetch = globalThis.fetch
  globalThis.fetch = async () => new Response(JSON.stringify({ ok: true }), { status: 200 })
  try {
    const tree = panel.render(panel.DistributionKeysSection({ keys: [keyRow], accounts: [], busy: false, onChanged: async () => {} }))
    /** 卡片化：key 行是卡片不是扁平行。 */
    const card = findAll(tree, (n) => n.props?.className === 'zsp-keycard')[0]
    assert.notEqual(card, undefined, '每把 key 一张卡片（zsp-keycard）')
    assert.equal(card.props['data-disabled'], false, '启用中的卡不带降透明度标记')
    /** 用量进度条：4.9M/5M = 98% ≥ 90% ⇒ 热态危险色。 */
    const bar = findAll(card, (n) => n.props?.className === 'zsp-bar')[0]
    assert.equal(bar.props['data-hot'], true, '用量 ≥90% 进度条转危险色')
    const text = textOf(tree)
    assert.match(text, /490万 \/ 500万 tokens · 12 次请求/, '已用/限额/请求数一行读全')
    /** 两步删除在渲染层成立：data-danger 的删除按钮存在，确认按钮只在武装后出现。 */
    assert.equal(findAll(tree, (n) => n.props?.['data-danger'] === true).length, 1, '初始只有普通删除按钮')
    assert.doesNotMatch(text, /确认删除？/, '未武装时不显示确认按钮')
    /** 空状态引导。 */
    const empty = panel.render(panel.DistributionKeysSection({ keys: [], accounts: [], busy: false, onChanged: async () => {} }))
    assert.match(textOf(empty), /还没有 API Key/, '空列表给引导文案')
  } finally {
    globalThis.fetch = originalFetch
  }
  const src = extractFunction('DistributionKeysSection')
  assert.match(src, /zsp-token-card/, '新 key 走强调卡（成功色描边 + 复制按钮）')
  assert.match(src, /navigator\.clipboard\.writeText/, 'token 有复制按钮')
  assert.match(src, /我已保存/, '强调卡有关闭动作（明文不常驻）')
  assert.match(src, /\+ 新建 API Key/, '创建表单折叠进按钮（平时不占面板）')
  assert.match(src, /confirmDeleteId/, '删除两步确认（武装 id state）')
  assert.match(src, /formatTokens\(preset\)/, '限额用预设分段选择')
})

/**
 * 1.0.0：模型栏旁「当前使用账号」——**只在选中本插件模型时显示**。
 *
 * 本组测试的第一条是 0.9.9 那次事故的回归闸：
 * 当时注册到 `conversation.input.model.label`（只被 renderSlot 调用、
 * **从未被任何包声明**），向未声明的槽注册会让整个 client bundle 的 apply 抛错，
 * 面板一起白掉。
 */
/* zcode-startplan-sidebar:begin */
/**
 * 左侧栏入口（本地补丁）占的两个**外壳**座位：不在 composer 注册表里，但同样是宿主
 * 已声明的（0.2.2 实测：`main` 是 keyed 中央面板；`sidebar.panellist` 是
 * sidebar.panel.icon 工厂声明的 list）。
 */
const DECLARED_SHELL_SLOTS = new Set(['main', 'sidebar.panellist'])
/* zcode-startplan-sidebar:end */

const DECLARED_COMPOSER_SLOTS = new Set([
  'conversation.input.attachments',
  'conversation.input.overlay',
  'conversation.input.permission',
  'conversation.input.left',
  'conversation.input.plan',
  'conversation.input.right', // ← workbuddy 积分徽标用的就是它
  'conversation.input.model',
  'conversation.input.activity',
  'conversation.composer.dock',
])

test('RouteBadge 插槽：只能注册到 composer 里**已声明**的槽', () => {
  /** 从源码抓出所有 slots.inject('…') 的座位名。 */
  const injected = [...SOURCE.matchAll(/slots\.inject\(\s*([A-Z_]+|'[^']+')/g)]
    .map((m) => m[1])
  assert.ok(injected.length >= 2, '应至少注册两个插槽（配置页 + 模型栏徽标）')

  /** 常量必须解析到实际字符串。 */
  const literal = (token) => {
    if (token.startsWith("'")) return token.slice(1, -1)
    const decl = new RegExp(`const ${token}\\s*=\\s*'([^']+)'`).exec(SOURCE)
    assert.notEqual(decl, null, `找不到常量 ${token} 的字面量`)
    return decl[1]
  }

  for (const token of injected) {
    const name = literal(token)
    assert.ok(
      DECLARED_COMPOSER_SLOTS.has(name) ||
        name === 'plugins.bundle.config' ||
        DECLARED_SHELL_SLOTS.has(name), // zcode-startplan-sidebar：外壳座位
      `插槽 ${name} 未在宿主 composer 注册表里声明 —— 向它注册会让整个 bundle 的 apply 抛错`,
    )
    assert.notEqual(name, 'conversation.input.model.label', '0.9.9 事故座位：只被 renderSlot 调用，从未声明')
  }

  /** 徽标必须落在模型座旁边的那一格。 */
  assert.match(SOURCE, /conversation\.input\.right/, '徽标座位必须是 conversation.input.right')
})

/**
 * @param {{ createPortal?: Function | null, hasDocument?: boolean }} [options]
 *   1.0.14 徽标多了用量弹窗：`createPortal` / `document` 在沙箱里可能缺席，
 *   两条路径都要能渲染（缺任一 → 弹窗降级为卡片内渲染，不抛）。
 *   用带 slot 的 React：`usageOpen` 要能被 onClick 真正翻过来、再渲染时留住。
 */
function buildRouteBadge(options = {}) {
  const Stateful = makeStatefulReact()
  /** uSES 桩：直接读快照（本组测的是「渲不渲染」，不是订阅时序）。 */
  const fakeReact = {
    ...Stateful,
    useSyncExternalStore: (subscribe, getSnapshot) => {
      Stateful.useState(0)
      return getSnapshot()
    },
  }
  const createPortal = options.createPortal === undefined ? null : options.createPortal
  const hasDocument = options.hasDocument !== false
  /**
   * 测试的假 React 不跑 effect，`/routing` 永远不会被拉。这里把 `routing` 那个
   * `useState` 的 **setter** 捞出来 —— 它是徽标里唯一 `useState(undefined)` 的 state
   * （其余初值是 false / null / 0）。`feedRouting` 直接调 setter，
   * 与真实 React 里 `setRouting(value)` 完全等价，不依赖 slot 序号。
   */
  const routingSetter = { set: null }
  /**
   * 最小假 DOM（1.0.14）：`Node` 基类让 `target instanceof Node` 成立；
   * `document` 收集监听器，测试可以手动触发（真实时序：document 捕获阶段
   * 先于 React 根容器派发）。`focus()` 只记 `activeElement`。
   */
  class Node {}
  class FakeElement extends Node {
    constructor(name) {
      super()
      this.name = name
      this.inside = new Set()
    }
    contains(other) {
      return other === this || this.inside.has(other)
    }
    focus() {
      doc.activeElement = this
    }
  }
  const docListeners = new Map()
  const winListeners = new Map()
  /** `window`：resize / scroll 监听的收集器（定位 effect 用到）。 */
  const fakeWindow = {
    innerWidth: 1280,
    innerHeight: 800,
    addEventListener: (type, fn) => {
      if (!winListeners.has(type)) winListeners.set(type, new Set())
      winListeners.get(type).add(fn)
    },
    removeEventListener: (type, fn) => {
      winListeners.get(type)?.delete(fn)
    },
    listenerCount: (type) => winListeners.get(type)?.size ?? 0,
  }
  const doc = {
    body: {},
    activeElement: null,
    addEventListener: (type, fn) => {
      if (!docListeners.has(type)) docListeners.set(type, new Set())
      docListeners.get(type).add(fn)
    },
    removeEventListener: (type, fn) => {
      docListeners.get(type)?.delete(fn)
    },
    /** 按注册顺序同步触发（≈ 捕获阶段）。 */
    dispatch: (type, event) => {
      for (const fn of [...(docListeners.get(type) ?? [])]) fn({ type, stopPropagation() {}, ...event })
    },
    listenerCount: (type) => docListeners.get(type)?.size ?? 0,
  }
  const fakeButton = new FakeElement('button')
  const fakePanel = new FakeElement('panel')
  /**
   * `fetch` / `setInterval` 桩：effect 被 flush 时轮询 effect 会真的去发请求、
   * 真的排一个 2 秒的 interval —— 进程永远不退出（node:test 等事件循环清空）。
   * 这里让 fetch 永远挂起（不落地、不抛），interval 不排期；调用次数可断言。
   */
  const fetchCalls = []
  const fakeFetch = (url, init) => {
    fetchCalls.push({ url, init })
    return new Promise(() => {})
  }
  const timers = { intervals: 0, timeouts: 0 }
  const fakeSetInterval = () => {
    timers.intervals += 1
    return 0
  }
  const fakeSetTimeout = (fn) => {
    timers.timeouts += 1
    return 0
  }
  /**
   * 本次渲染调了几个 hook。`__hooks.end()` 的返回值没人接，而早退的路径恰恰
   * 需要这个数：两条路径（选中 / 未选中本插件模型）必须相等，否则 React 会抛
   * 「Rendered fewer hooks than expected」。`begin()` 负责归零。
   */
  const hookTally = { count: 0, last: undefined }
  const originalBegin = Stateful.__hooks.begin
  Stateful.__hooks.begin = (expected) => {
    hookTally.count = 0
    return originalBegin(expected)
  }
  const tally =
    (fn) =>
    (...args) => {
      hookTally.count += 1
      return fn(...args)
    }
  const trackingReact = {
    ...fakeReact,
    useState: tally((initial) => {
      const ret = fakeReact.useState(initial)
      if (initial === undefined && routingSetter.set === null) routingSetter.set = ret[1]
      return ret
    }),
    useEffect: tally(fakeReact.useEffect),
    useRef: tally(fakeReact.useRef),
    useCallback: tally(fakeReact.useCallback),
    useSyncExternalStore: tally(fakeReact.useSyncExternalStore),
  }
  const code = `
    const h = React.createElement
    const { useState, useRef, useCallback, useEffect } = React
    const API = '/api/zcode-start-plan'
    const ROUTING_POLL_MS = 2000
    const PROVIDER_PREFIX = 'zcode-start-plan'
    const useSyncExternalStore = React.useSyncExternalStore
    const createPortal = __createPortal
    const document = __hasDocument ? __document : undefined
    const Node = __Node
    const fetch = __fetch
    const setInterval = __setInterval
    const setTimeout = __setTimeout
    const window = __window
    const CSS = __CSS
    ${extractFunction('placeUsagePopover')}
    ${extractFunction('formatUsedPercent')}
    ${extractFunction('formatTokens')}
    ${extractFunction('formatEffective')}
    // 1.0.14 弹窗内容改为与设置页账号卡片**同一个组件**（QuotaMeter）和同一套
    // 标题行 class（zsp-dot / zsp-name，渠道名走 channelLabel）。UsagePopover 引用了它们，
    // 这里必须一并切进来 —— 少一个就是 ReferenceError。注意这是 eval 代码，只能用 // 注释。
    ${extractFunction('formatRemaining')}
    ${extractFunction('channelLabel')}
    ${extractFunction('QuotaMeter')}
    ${extractFunction('UsagePopover')}
    ${extractFunction('ModelRouteBadge')}
    return { ModelRouteBadge, UsagePopover, placeUsagePopover, formatUsedPercent, QuotaMeter, CSS }
  `
  const mod = new Function(
    'React', '__createPortal', '__hasDocument', '__document', '__Node', '__fetch', '__setInterval', '__setTimeout', '__window', '__CSS',
    code,
  )(
    trackingReact, createPortal, hasDocument, doc, Node, fakeFetch, fakeSetInterval, fakeSetTimeout, fakeWindow,
    /** 与源码同一个值（`extractCssTemplate` 抠出来的是模板字符串原文，`${` 插值一个没有）。 */
    extractCssTemplate(),
  )
  let pendingRouting
  return {
    render: (props) => {
      /**
       * ⚠ 必须包成函数节点再交给 resolve：它只在 type 是函数时才 `__hooks.begin()`
       * 重置 hook 计数。直接传 `ModelRouteBadge(props)` 的返回值（根是 `span`）
       * 会让第二次渲染从上次的 hook 序号继续数 —— slot 全部错位。
       */
      const tree = resolve(trackingReact.createElement(mod.ModelRouteBadge, props), trackingReact)
      hookTally.last = hookTally.count
      /** 绑定 ref（假 React 的 resolve 不处理 ref）：按钮 → 徽标，面板 → 弹窗根。 */
      const btn = findAll(tree, (n) => n.type === 'button' && n.props.className === 'zsp-route')[0]
      if (btn?.props.ref) btn.props.ref.current = fakeButton
      const dlg = findAll(tree, (n) => n.props?.role === 'dialog')[0]
      if (dlg?.props.ref) dlg.props.ref.current = fakePanel
      if (pendingRouting !== undefined && routingSetter.set !== null) {
        routingSetter.set(pendingRouting)
        pendingRouting = undefined
      }
      return tree
    },
    UsagePopover: mod.UsagePopover,
    placeUsagePopover: mod.placeUsagePopover,
    formatUsedPercent: mod.formatUsedPercent,
    QuotaMeter: mod.QuotaMeter,
    /** 源码里真实的那份样式表原文（测试断言「弹窗注入的就是它」）。 */
    css: mod.CSS,
    /** 假 React 本体：测试要用 `resolve(node, badge.react)` 展开某个组件（如 QuotaMeter）。 */
    react: trackingReact,
    document: doc,
    window: fakeWindow,
    /** 造一个「是 Node」的元素（真实 pointerdown 的 target 一定是 Node）。 */
    element: (name) => {
      const el = new FakeElement(name)
      return el
    },
    fakeButton,
    fakePanel,
    effects: trackingReact.__effects ?? Stateful.__effects,
    fetchCalls,
    timers,
    /** 直接渲染弹窗（纯展示组件，props 驱动），不经徽标的轮询状态机。 */
    renderPopover: (props) => resolve(trackingReact.createElement(mod.UsagePopover, props), trackingReact),
    /**
     * 把一份 `/routing` 响应塞进徽标（= 轮询回来了）。要先 render 过一次才有 setter；
     * 之后的渲染就能读到。
     */
    /** 最近一次 `render()` 调用的 hook 数（含早退路径）。 */
    hooksUsed: () => hookTally.last,
    feedRouting: (value) => {
      /** 还没拿到 setter（没 render 过）就先记着，首次渲染后由 render() 补调。 */
      if (routingSetter.set === null) {
        pendingRouting = value
        return
      }
      routingSetter.set(value)
    },
  }
}

/** 造一个最简 model directory：`store` 是 uSES 可用的外部 store。 */
function fakeDirectory(current) {
  return {
    store: {
      getSnapshot: () => ({ current }),
      subscribe: () => () => {},
    },
  }
}

test('ModelRouteBadge: 未选中本插件模型时**不渲染**（选中它才显示）', () => {
  const badge = buildRouteBadge()
  const cases = [
    [null, '空会话（没有选中模型）'],
    [{ provider: 'deepseek', model: 'deepseek-v4.1-flash' }, '别的 provider'],
    [{ provider: 'workbuddy', model: 'WB.1' }, 'workbuddy 的模型'],
  ]
  for (const [current, label] of cases) {
    assert.equal(
      badge.render({ directory: fakeDirectory(current) }),
      null,
      `${label} 下不应出现徽标`,
    )
  }
  /** 目录缺席（旧宿主 / 无会话）也不能炸。 */
  assert.equal(badge.render({ directory: undefined }), null, '没有 directory 时静默不渲染')
})

test('ModelRouteBadge: 样式照抄 workbuddy 积分徽标（内联、无描边、11px 注释级）', () => {
  const src = extractFunction('ModelRouteBadge')

  /**
   * 与 `@venshell/dsh-workbuddy-connect` 的 wrapperStyle / buttonStyle$1 /
   * creditStyle 逐条对齐：用户的诉求是「字体和外框和 workbuddy 一样」。
   */
  assert.match(src, /transform: 'translateY\(2px\)'/, '外层容器要下移 2px 与相邻控件对齐')
  assert.match(src, /height: 30/, '按钮高 30（与 composer 控件一致）')
  assert.match(src, /border: 0/, '**不能有外框**')
  assert.match(src, /background: 'transparent'/, '透明背景')
  assert.match(src, /borderRadius: 8/, '圆角 8（虽然无边框，hover 区仍是圆角）')
  assert.match(src, /fontSize: 11/, '字号 11')
  assert.match(src, /lineHeight: '16px'/, '行高 16px')
  assert.match(src, /--dsw-alias-label-tertiary/, '文字用 tertiary 色（注释级）')
  assert.match(src, /wrapperStyle/, '有外层 wrapper（workbuddy 同结构）')
  assert.match(src, /creditStyle/, '标签用 creditStyle 同款排版')

  /** 不允许再退回「药丸徽标」：描边 / 绿点 / 大圆角都是被否掉的样子。 */
  assert.doesNotMatch(src, /border: '1px/, '不应有描边')
  assert.doesNotMatch(src, /zsp-route-dot/, '不再渲染状态圆点')
  assert.doesNotMatch(src, /999px/, '不做药丸形')
})

test('ModelRouteBadge: 选中本插件模型才算 mine，且只显示确定账号', () => {
  const src = extractFunction('ModelRouteBadge')
  assert.match(src, /startsWith\(PROVIDER_PREFIX\)/, '按前缀判归属')
  assert.match(src, /directory\?\.store/, '读宿主的 model directory')
  assert.match(src, /useSyncExternalStore/, '订阅而不是轮询目录')
  assert.match(src, /lastRouted/, '数值来自 /routing 的 lastRouted（实时）')
  /**
   * 显示规则：**不出现「待路由」这种不确定文案**，一律给出确定账号 ——
   *   · 钉定栏位 → 用所选账号 id 在池子里查昵称（选哪个显示哪个）
   *   · 统一栏位有派发记录 → 真实路由到的账号
   *   · 统一栏位还没派发 → `/routing` 的 preview（快过期先用排序的第一个）
   */
  assert.match(src, /preview/, '统一栏位用 preview 兜底（而不是「待路由」）')
  assert.match(src, /pinnedAccountId/, '钉定栏位按所选账号 id 查昵称')
  assert.match(src, /routing\?\.accounts/, '昵称来自 /routing 的 accounts 表')
  assert.doesNotMatch(src, /'待路由'/, '不应再出现「待路由」文案')
  assert.match(src, /'-acct-'/, '钉定栏位要能从 provider id 切出账号 id')

  /**
   * 只显示账号名：不加「钉定」「当前账号」这类前缀 ——
   * 徽标本身就是「当前使用账号」，再写一遍属于冗余（用户明确要求去掉）。
   */
  assert.doesNotMatch(src, /'钉定'/, '徽标文案里不能出现「钉定」二字')
  assert.doesNotMatch(src, /'当前账号'/, '徽标文案里不能出现「当前账号」前缀')
})

/**
 * 额度占比圆环：几何参数必须与宿主「上下文使用量」圆环一致，
 * 否则并排时会看出两套控件。实测宿主那个圆环是：
 *   viewBox="0 0 14 14"  r=5.5  stroke-width 2  rotate(-90 7 7)  + stroke-dasharray
 */
test('ModelRouteBadge: 额度圆环与上下文使用量圆环同几何（14×14 / r5.5 / rotate -90）', () => {
  const src = extractFunction('ModelRouteBadge')
  assert.match(src, /RING_R = 5\.5/, '半径必须是 5.5（与上下文圆环一致）')
  assert.match(src, /2 \* Math\.PI \* RING_R/, '周长由半径算，不写死')
  assert.match(src, /viewBox: '0 0 14 14'/, 'viewBox 14×14')
  assert.match(src, /width: 14,[\s\S]{0,40}height: 14/, '渲染尺寸 14×14')
  assert.match(src, /rotate\(-90 7 7\)/, '起点转到 12 点方向 ⇒ 顺时针占据')
  assert.match(src, /strokeDasharray/, '用 dasharray 表达占比')
  assert.match(src, /strokeWidth: 2/, '线宽 2')

  /** 未知占比只画灰底，不编造进度。 */
  assert.match(src, /ratio === undefined \|\| ratio === null/, '占比未知时只画底圈')
  /** 快用完转危险色（与面板进度条同一套语义）。 */
  assert.match(src, /ratio >= 0\.9[\s\S]{0,60}label-danger/, '≥90% 转危险色')
  /** 圆环必须是装饰，不能抢走按钮的可访问名。 */
  assert.match(src, /'aria-hidden': 'true'/, '圆环 aria-hidden')
})

test('ModelRouteBadge: 源码里没有任何「未声明插槽」的残留引用', () => {
  /**
   * 0.9.9 事故座位 = `conversation.input.model` + `.label`。
   * 拼出来再查，避免本文件自己成为匹配对象。
   */
  const BANNED = `conversation.input.model${'.'}label`
  assert.equal(SOURCE.includes(BANNED), false, `这个座位在宿主里根本不存在：${BANNED}`)
})

/* ── 1.0.14 徽标用量弹窗 ─────────────────────────────────────────────
 * 用户诉求：点输入框右下角的账号徽标，在**上方**弹一个**中轴对称**的弹窗，
 * 显示当前所选账号的「已用 / 全部」与已用百分比。
 * ─────────────────────────────────────────────────────────────────── */

/**
 * 宽度不再写死 264（1.0.14 实机第二次反馈：定宽把说明文字挤成两行）。
 * 面板按内容撑开，真实宽度由调用处量好传进来（第 4 个参数）。
 * 下面各用例统一喂 264 以便与旧断言的数值对得上；真实值可能是任意正数。
 */
const W = 264

/**
 * ⚠ 没量到宽度就**不定位**（返回 null）。调用处据此把面板先隐藏着挂上，量到
 * 宽度再显示 —— 面板不会先按估值出现在某处、再跳到真实位置。
 */
test('placeUsagePopover: 没量到宽度时不定位（返回 null），不拿估值瞎摆', () => {
  const { placeUsagePopover } = buildRouteBadge()
  const rect = { left: 560, top: 700, width: 80, bottom: 730 }
  const vp = { width: 1200, height: 800 }
  for (const bad of [undefined, null, 0, -1, NaN, Infinity, '264']) {
    assert.equal(placeUsagePopover(rect, vp, 168, bad), null, `宽度 ${String(bad)} 不该定位`)
  }
})

test('placeUsagePopover: 面板中线 = 徽标中线，弹在上方，箭头指向徽标', () => {
  const { placeUsagePopover } = buildRouteBadge()
  /** 视口 1200×800，徽标居中：面板 264 宽 → 左缘 = 600 − 132。 */
  const pos = placeUsagePopover({ left: 560, top: 700, width: 80, bottom: 730 }, { width: 1200, height: 800 }, 168, W)
  assert.equal(pos.width, 264, '面板宽 = 量到的宽度')
  assert.equal(pos.left, 468, '左右对称：面板中线 = 徽标中线 600')
  assert.equal(pos.placement, 'above', '优先弹在徽标上方')
  /** fixed 坐标：底边 = 徽标顶再上移 8px → bottom = 800 − 700 + 8。 */
  assert.equal(pos.bottom, 108, '底边贴徽标顶 + 8px 间距')
  assert.equal(pos.top, undefined, '上方时不用 top')
  assert.equal(pos.arrowLeft, 132, '箭头在面板正中（600 − 468），正对徽标')
})

test('placeUsagePopover: 宽度跟随量到的值（按内容撑开），小数向上取整', () => {
  const { placeUsagePopover } = buildRouteBadge()
  /** 真实内容比 264 宽：左缘左移，中线仍在 600，箭头仍在正中。 */
  const wide = placeUsagePopover({ left: 560, top: 700, width: 80, bottom: 730 }, { width: 1200, height: 800 }, 168, 411.4)
  assert.equal(wide.width, 412, 'offsetWidth 可能带小数，向上取整避免内容被裁')
  assert.equal(wide.left, 600 - 206, '中线对齐跟随真实宽度')
  assert.equal(wide.arrowLeft, 206, '箭头 = 中线 − 左缘')
  /** 比 264 窄也同样成立。 */
  const narrow = placeUsagePopover({ left: 560, top: 700, width: 80, bottom: 730 }, { width: 1200, height: 800 }, 168, 180)
  assert.equal(narrow.width, 180)
  assert.equal(narrow.left, 510)
  assert.equal(narrow.arrowLeft, 90)
})

test('placeUsagePopover: 徽标贴边时面板平移，箭头仍跟着徽标', () => {
  const { placeUsagePopover } = buildRouteBadge()
  /** 贴右缘：中线 1180，面板左缘被夹到 1200 − 12 − 264 = 924。 */
  const right = placeUsagePopover({ left: 1140, top: 700, width: 80, bottom: 730 }, { width: 1200, height: 800 }, 168, W)
  assert.equal(right.left, 924, '右侧至少留 12px')
  assert.equal(right.arrowLeft, 256, '箭头 = 1180 − 924，夹在面板右缘内 8px 处')
  /** 贴左缘：中线 40，面板左缘 12 → 箭头 28。 */
  const left = placeUsagePopover({ left: 0, top: 700, width: 80, bottom: 730 }, { width: 1200, height: 800 }, 168, W)
  assert.equal(left.left, 12, '左侧至少留 12px')
  assert.equal(left.arrowLeft, 28)
})

test('placeUsagePopover: 上方放不下才翻到下方', () => {
  const { placeUsagePopover } = buildRouteBadge()
  /** 徽标顶离视口顶只有 100px，面板要 168：上方放不下 → 翻到下方。 */
  const pos = placeUsagePopover({ left: 560, top: 100, width: 80, bottom: 130 }, { width: 1200, height: 800 }, 168, W)
  assert.equal(pos.placement, 'below')
  assert.equal(pos.top, 138, '顶边 = 徽标底 + 8')
  assert.equal(pos.bottom, undefined)
  /** 中线对齐在下方同样成立。 */
  assert.equal(pos.left, 468)
  assert.equal(pos.arrowLeft, 132)
})

test('placeUsagePopover: 窄视口下面板收窄且不出界', () => {
  const { placeUsagePopover } = buildRouteBadge()
  const pos = placeUsagePopover({ left: 100, top: 500, width: 80, bottom: 530 }, { width: 240, height: 600 }, 168, W)
  assert.equal(pos.width, 216, '视口 240 − 两侧 12')
  assert.equal(pos.left, 12)
  assert.ok(pos.left + pos.width <= 240 - 12, '右侧不出界')
})

/** 宽度是按内容撑开的，但弹窗的壳对它设了上限：超长昵称 / 文案不能撑成整屏。 */
test('placeUsagePopover: 量到的宽度超过视口可用宽度时被夹住（与壳的 maxWidth 一致）', () => {
  const { placeUsagePopover } = buildRouteBadge()
  /** 视口只有 400 宽：面板即使量到 700，也要夹到 400 − 24 = 376。 */
  const pos = placeUsagePopover({ left: 160, top: 500, width: 80, bottom: 530 }, { width: 400, height: 600 }, 168, 700)
  assert.equal(pos.width, 376)
  assert.equal(pos.left, 12)
  assert.ok(pos.left + pos.width <= 400 - 12)
})

test('formatUsedPercent: 0 写 0%，<10% 留一位小数，其余取整，未知给 —', () => {
  const { formatUsedPercent } = buildRouteBadge()
  assert.equal(formatUsedPercent(0), '0%')
  assert.equal(formatUsedPercent(0.004), '0.4%', '0.4% 不能显示成「0%」（看着像没用过）')
  assert.equal(formatUsedPercent(0.0004), '<0.1%', '200 / 300万 这种极小值不能显示成「0.0%」')
  assert.equal(formatUsedPercent(0.00049), '<0.1%', '0.049% 四舍五入后仍是 0.0 → 写 <0.1%')
  assert.equal(formatUsedPercent(0.0005), '0.1%', '0.05% 四舍五入到一位小数 = 0.1')
  assert.equal(formatUsedPercent(0.001), '0.1%', '到 0.1% 就如实写')
  assert.equal(formatUsedPercent(0.0994), '9.9%', '先截到一位小数再判档，不进位成 10.0%')
  assert.equal(formatUsedPercent(0.0995), '10%', '进位到 10.0% 后走取整档')
  assert.equal(formatUsedPercent(0.1234), '12%')
  assert.equal(formatUsedPercent(1), '100%')
  assert.equal(formatUsedPercent(1.7), '100%', '封顶')
  assert.equal(formatUsedPercent(-0.2), '—', '负数当未知，不显示负百分比')
  assert.equal(formatUsedPercent(null), '—')
  assert.equal(formatUsedPercent(undefined), '—')
  assert.equal(formatUsedPercent(NaN), '—')
})

/**
 * 1.0.14 实机反馈后的设计：弹窗内容**与设置页账号卡片一模一样**。
 * 怎么在测试里钉住「一模一样」？不靠比对样式字符串，而是断言**结构同源**：
 * 标题行用的是同一套 class（`zsp-row` / `zsp-dot` / `zsp-name` / `zsp-muted`），
 * 进度条是**同一个组件**（`QuotaMeter`，harness 把它切进来并导出），
 * 文案格式由它自己生成（原值 `剩余 x/y`，不是「万」的缩写）。
 */
const POPOVER_BASE = {
  nickname: 'htbjs398',
  index: 1,
  channel: 'bigmodel',
  enabled: true,
  usage: { used: 1_200_000, total: 3_000_000, remaining: 1_800_000, planName: 'GLM-5.4', expiresAt: null },
  ratio: 0.4,
  busy: false,
  onRefresh: () => {},
  style: { left: 468, width: 264, bottom: 108 },
  arrowLeft: 132,
  /** 与真实调用处一致：`${nickname} 用量`。 */
  label: 'htbjs398 用量',
}
const titleRowOf = (tree) => findAll(tree, (n) => n.type === 'div' && n.props?.className === 'zsp-row')[0]
/** 标题行第 3 个子节点：灰色「#序号 · 渠道」。 */
const metaOf = (tree) => titleRowOf(tree).children[2]
const meterOf = (tree) => findAll(tree, (n) => n.type === 'div' && n.props?.className === 'zsp-meter')[0]
/** `QuotaMeter` 的 caption 是 `zsp-muted zsp-meter-caption` 两个 class，用 includes。 */
const captionOf = (tree) => findAll(meterOf(tree) ?? { children: [] }, (n) => typeof n.props?.className === 'string' && n.props.className.includes('zsp-meter-caption'))[0]
/** 说明文字的**每一行**（拆行后是多个 span；不拆时只有 1 个）。 */
const captionLinesOf = (tree) => findAll(meterOf(tree) ?? { children: [] }, (n) => typeof n.props?.className === 'string' && n.props.className.includes('zsp-meter-caption')).map(textOf)

/**
 * 在**冻结的时钟**下跑一段测试：`Date.now()` 恒为 `now`，跑完必还原（try/finally）。
 *
 * 为什么需要：`QuotaMeter` 里的相对时长（`formatRemaining`）读真实时钟，两次渲染只要
 * 跨过分钟边界，文案就会差 1 分钟 —— 断言会「偶尔」失败。钉住时钟后结果完全确定。
 * `expiresAt` 也要在回调**内部**按这个 `now` 算，才与冻结的时钟对得上。
 */
function withFrozenNow(now, run) {
  const realNow = Date.now
  Date.now = () => now
  try {
    return run(now)
  } finally {
    Date.now = realNow
  }
}
const barFillOf = (tree) => findAll(meterOf(tree), (n) => n.type === 'span')[0]

test('UsagePopover: 标题行与设置页账号卡片同结构（● 账号名 #序号 · 渠道）', () => {
  const { renderPopover } = buildRouteBadge()
  const tree = renderPopover(POPOVER_BASE)
  const row = titleRowOf(tree)
  assert.ok(row, '标题行是 .zsp-row（与 AccountCard 同一个 class）')
  const [dot, name, meta] = row.children
  assert.equal(dot.props.className, 'zsp-dot')
  assert.equal(dot.props['data-on'], true, '启用中的账号亮绿点（data-on=true）')
  assert.equal(name.props.className, 'zsp-name', '昵称用 .zsp-name（加粗）')
  assert.equal(textOf(name), 'htbjs398')
  assert.equal(meta.props.className, 'zsp-muted')
  assert.equal(textOf(meta), '#1 · bigmodel', '「#序号 · 渠道」与设置页卡片同一措辞')
  /** 渠道原样透传：zai 就是 zai，不能被兜底成 bigmodel。 */
  assert.equal(textOf(metaOf(renderPopover({ ...POPOVER_BASE, channel: 'zai' }))), '#1 · zai')
  /** 停用的账号：灰点。 */
  assert.equal(titleRowOf(renderPopover({ ...POPOVER_BASE, enabled: false })).children[0].props['data-on'], false)
  /** 老后端不带 index：只显示渠道，不编「#0」。 */
  assert.equal(textOf(metaOf(renderPopover({ ...POPOVER_BASE, index: undefined }))), 'bigmodel')
  assert.equal(textOf(metaOf(renderPopover({ ...POPOVER_BASE, index: null }))), 'bigmodel')
  /** 面板左对齐排版（设置页卡片就是左对齐），刷新按钮在右上角不挤内容行。 */
  assert.equal(row.props.style.paddingRight, 24, '标题行给右上角的刷新按钮让位')
  /** 箭头仍指向徽标中轴：面板位置对称，内容左对齐。按特征找，不数下标（样式表也排在前面）。 */
  const arrow = tree.children.find((n) => n.type === 'div' && n.props['aria-hidden'] === 'true')
  assert.ok(arrow, '小箭头存在')
  assert.equal(arrow.props.style.left, 132)
  assert.match(arrow.props.style.transform, /translate\(-50%/)
  const refresh = findAll(tree, (n) => n.type === 'button')[0]
  assert.equal(refresh.props.className, 'zsp-usage-refresh')
  assert.equal(refresh.props.style.position, 'absolute')
  assert.ok(refresh.props.style.right > 0 && refresh.props.style.top > 0, '绝对定位到右上角')
  assert.equal(tree.props.role, 'dialog')
  assert.equal(tree.props.tabIndex, -1)
  assert.equal(tree.props['aria-busy'], false)
})

test('UsagePopover: 进度条就是设置页那个 QuotaMeter（同一组件、画剩余、原值文案）', () => {
  const badge = buildRouteBadge()
  const { renderPopover, QuotaMeter } = badge
  const tree = renderPopover(POPOVER_BASE)
  const meter = meterOf(tree)
  assert.ok(meter, '进度条节点存在')
  /**
   * 同源性：harness 的 resolve 会把函数组件就地展开（树里不留函数节点），所以用
   * **反证**：直接用设置页那个 `QuotaMeter`、带上弹窗传的同一组 props（含 `splitCaption`）
   * 渲染，产物必须与弹窗里那段**逐字段相等**。若弹窗自己另写了一个条，这里一定对不上。
   */
  const fromSettingsPage = resolve(
    {
      type: QuotaMeter,
      props: { remaining: 1_800_000, total: 3_000_000, planName: 'GLM-5.4', expiresAt: null, splitCaption: true },
      children: [],
    },
    badge.react,
  )
  assert.deepEqual(meter, fromSettingsPage)
  const bar = findAll(meter, (n) => n.type === 'div' && n.props?.className === 'zsp-bar')[0]
  assert.ok(bar, '.zsp-bar 存在')
  assert.equal(bar.props['data-pending'], false, '不是待生效条纹（QuotaMeter 写的是 pending === true）')
  /** 画的是**剩余**占比（与设置页一致）：1800000/3000000 = 60%。 */
  assert.equal(barFillOf(tree).props.style.width, '60%')
  assert.equal(textOf(captionOf(tree)), '剩余 1,800,000/3,000,000 · GLM-5.4', '原值 + 模型名，与设置页一字不差（不是「万」缩写）')
})

test('UsagePopover: 说明在「到期」前拆成两行（只拆排版，文案片段与设置页同源）', () => {
  const { renderPopover } = buildRouteBadge()
  /**
   * 时钟冻结：`Date.now()` 恒为 NOW，相对时长与「今天 / 明天」都确定。
   * `expiresAt` 必须在回调**内部**按这个 `now` 算，才与冻结的时钟对得上。
   */
  const NOW = Date.UTC(2026, 11, 27, 14, 10, 0)
  withFrozenNow(NOW, (now) => {
    const expiresAt = now + 10 * 3_600_000 + 50 * 60_000
    const lines = captionLinesOf(renderPopover({ ...POPOVER_BASE, usage: { ...POPOVER_BASE.usage, expiresAt } }))
    assert.equal(lines.length, 2, '拆成两行')
    assert.equal(lines[0], '剩余 1,800,000/3,000,000 · GLM-5.4', '第一行：剩余 + 模型（不带「 · 」尾巴）')
    /** 时钟冻结后相对时长是确定的，可以精确断言。 */
    assert.match(lines[1], /^[\d/ ]*\d{2}:\d{2} 到期（10 小时 50 分后）$/, '第二行：到期 + 相对时长')
    /**
     * 文案同源（硬证明，且与时钟无关）：同一个 `expiresAt` 交给设置页那个 `QuotaMeter`
     * （不拆行）得到的那一句话，必须等于弹窗两行用「 · 」拼回去的结果。
     */
    const settingsText = textOf(buildPanel().QuotaMeter({ remaining: 1_800_000, total: 3_000_000, planName: 'GLM-5.4', expiresAt }).children[1])
    assert.equal(lines.join(' · '), settingsText, '两行拼回去 = 设置页原句')
    /** 没有到期信息时只有一行：不留空行、不留「 · 」尾巴。 */
    const noExpire = captionLinesOf(renderPopover(POPOVER_BASE))
    assert.deepEqual(noExpire, ['剩余 1,800,000/3,000,000 · GLM-5.4'])
  })
})

test('QuotaMeter: 不传 splitCaption 时说明仍是一句话（设置页账号卡片的行为不变）', () => {
  const panel = buildPanel()
  /** 时钟冻结：相对时长与「今天 / 明天」都确定，断言不随运行时刻飘。 */
  const NOW = Date.UTC(2026, 11, 27, 14, 10, 0)
  withFrozenNow(NOW, (now) => {
    const expiresAt = now + 3 * 3_600_000
    const tree = panel.QuotaMeter({ remaining: 7_876_044, total: 8_000_000, planName: 'GLM-5.3', expiresAt })
    /** 仍然是 2 个子节点：条 + 一句话（没有拆成多个 span）。 */
    assert.equal(tree.children.length, 2)
    const captions = findAll(tree, (n) => typeof n.props?.className === 'string' && n.props.className.includes('zsp-meter-caption'))
    assert.equal(captions.length, 1, '只有一行说明')
    /**
     * 与拆行前的旧公式逐字相同：`剩余 x/y · 模型 · <时刻> 到期（3 小时后）`。
     * ⚠ 时刻前缀不写死带不带日期：`formatEffective` 今天只给 HH:MM、跨天才带日期，
     * 随机器时区而异 —— 只断言结构。
     */
    const text = textOf(tree.children[1])
    assert.match(text, /^剩余 7,876,044\/8,000,000 · GLM-5\.3 · [\d/ ]*\d{2}:\d{2} 到期（3 小时后）$/)
    /** 未生效（待生效）的那句话同样不拆。 */
    const pendingTree = panel.QuotaMeter({ pending: true, effectiveAt: now + 60_000, expiresAt })
    assert.equal(findAll(pendingTree, (n) => typeof n.props?.className === 'string' && n.props.className.includes('zsp-meter-caption')).length, 1)
    assert.match(textOf(pendingTree.children[1]), /^[\d/ ]*\d{2}:\d{2} 起可用 · [\d/ ]*\d{2}:\d{2} 到期（3 小时后）$/)

    /**
     * 拆行只动排版不动文案：splitCaption=true 时两行用「 · 」拼回去 === 不拆时的那一句话。
     * （同一个零件、同一组数据、同一个冻结时钟 —— 这是「文案只有一个源头」的直接证据。）
     */
    const split = panel.QuotaMeter({ remaining: 7_876_044, total: 8_000_000, planName: 'GLM-5.3', expiresAt, splitCaption: true })
    const splitLines = findAll(split, (n) => typeof n.props?.className === 'string' && n.props.className.includes('zsp-meter-caption')).map(textOf)
    assert.equal(splitLines.length, 2)
    assert.equal(splitLines.join(' · '), text)
  })
})

test('UsagePopover: 进度条不铺满弹窗，宽度跟说明内容走（按内容宽自适应）', () => {
  const { renderPopover } = buildRouteBadge()
  /**
   * 包裹元素 = 直接把 `.zsp-meter` 当孩子的那个 div（树节点没有 parent 指针，
   * 所以按「孩子里有它」找）。`QuotaMeter` 不收 `style`，宽度只能由它给。
   */
  const wrapOf = (tree) => findAll(tree, (n) => (n.children ?? []).some((c) => c?.props?.className === 'zsp-meter'))[0]
  const wrap = wrapOf(renderPopover(POPOVER_BASE))
  assert.ok(wrap, '找到进度条的包裹元素')
  const s = wrap.props.style
  assert.equal(s.width, 'max-content', '宽度 = 内容自然宽度，而不是被拉到面板宽')
  assert.equal(s.maxWidth, '100%', '极端窄视口下仍不出界')
  assert.equal(s.alignSelf, undefined, '面板是块级容器，alignSelf 无效 —— 不留废样式')
  assert.equal(s.marginTop, 8, '与设置页卡片的行间距一致')
})

test('UsagePopover: 到期时间带相对时长（与设置页同格式）', () => {
  const { renderPopover } = buildRouteBadge()
  /** 时钟冻结 → 37 小时后确定是「1 天 13 小时后」，不会因毫秒误差掉成「1 天 12 小时 59 分」。 */
  const NOW = Date.UTC(2026, 11, 27, 14, 10, 0)
  withFrozenNow(NOW, (now) => {
    const expiresAt = now + 37 * 3_600_000
    const lines = captionLinesOf(renderPopover({ ...POPOVER_BASE, usage: { ...POPOVER_BASE.usage, expiresAt } }))
    assert.equal(lines.length, 2, '弹窗里说明拆成两行')
    assert.equal(lines[0], '剩余 1,800,000/3,000,000 · GLM-5.4', '第一行不带到期')
    assert.match(lines[1], /^[\d/ ]*\d{2}:\d{2} 到期（1 天 13 小时后）$/, '第二行：绝对时间 + 相对时长')
    /** 文案同源：同一个 expiresAt 给设置页那个 QuotaMeter（不拆行），那一句话 = 两行拼回去。 */
    const settingsText = textOf(buildPanel().QuotaMeter({ remaining: 1_800_000, total: 3_000_000, planName: 'GLM-5.4', expiresAt }).children[1])
    assert.equal(lines.join(' · '), settingsText, '两行拼回去 = 设置页原句')
    /** 没有到期信息时只有一行，不写到期、不留 undefined。 */
    const noExpire = captionLinesOf(renderPopover(POPOVER_BASE))
    assert.equal(noExpire.length, 1)
    assert.doesNotMatch(noExpire.join(' '), /到期|undefined|null/)
  })
})

test('UsagePopover: 「刷新」busy 时用 aria-disabled 而非 disabled（不丢焦点）', () => {
  const { renderPopover } = buildRouteBadge()
  let clicks = 0
  const tree = renderPopover({ ...POPOVER_BASE, busy: true, onRefresh: () => { clicks += 1 } })
  assert.equal(tree.props['aria-busy'], true)
  const refresh = findAll(tree, (n) => n.type === 'button')[0]
  assert.equal(refresh.props['aria-disabled'], true)
  assert.equal(refresh.props.disabled, undefined, '不用 disabled：busy 时按钮会失焦')
  assert.equal(textOf(refresh), '…')
  assert.equal(refresh.props['aria-label'], '正在刷新用量')
  /** 闸门在徽标的 checkNow 里，按钮本身仍可点（事件到得了）。 */
  refresh.props.onClick()
  assert.equal(clicks, 1)
})

test('UsagePopover: 用量未知时如实写原因，不画进度条、不拿 0 冒充', () => {
  const { renderPopover } = buildRouteBadge()
  for (const usage of [null, undefined, { used: null, total: null, remaining: null }]) {
    const tree = renderPopover({ ...POPOVER_BASE, usage, ratio: null, unknownReason: 'failed' })
    const text = textOf(tree)
    assert.match(text, /余额接口暂不可用/, '后端明确说 failed → 失败态文案')
    assert.doesNotMatch(text, /剩余 0|剩余 null|\/0|\/null/, '未知不编数')
    assert.equal(meterOf(tree), undefined, '未知时不画 QuotaMeter（它会把 null 画成「剩余 0」）')
    /** 标题行照常显示：账号是谁与用量是否已知无关。 */
    assert.equal(textOf(metaOf(tree)), '#1 · bigmodel')
  }
})

test('UsagePopover: 未知原因只认后端明确的 unknownReason，不从 source 反推', () => {
  const { renderPopover } = buildRouteBadge()
  const textFor = (unknownReason) =>
    textOf(renderPopover({ ...POPOVER_BASE, usage: null, ratio: null, unknownReason }))
  assert.match(textFor('pending'), /用量加载中…/)
  assert.doesNotMatch(textFor('pending'), /企业版|不可用|暂无额度/, '加载中不是错误')
  assert.match(textFor('failed'), /余额接口暂不可用/)
  /** 企业版一句与设置页 AccountCard **同一措辞**。 */
  assert.match(textFor('enterprise'), /企业版：服务端不下发用量数字/)
  assert.match(textFor('no-quota'), /该账号名下暂无额度/)
  assert.doesNotMatch(textFor('no-quota'), /企业版/, '没桶不是企业版')
  assert.match(textFor('unavailable'), /暂未取到用量/)
  assert.match(textFor(undefined), /暂未取到用量/, '后端没给原因 → 中性文案')
})

test('UsagePopover 回归：旧后端响应（无 usage、source=upstream）不得说成企业版', () => {
  /**
   * 实测 bug（1.0.14 部署后）：前端已是新版、后端模块仍是旧版时，`/routing` 的
   * `accounts[]` 不带 `usage`，但 `quota.source === 'upstream'`（余额拉到了）。
   * 旧实现用 `source === 'upstream' && !usage` 反推「企业版套餐」，于是设置页明明有
   * 额度、弹窗却说企业版。这里把那个响应形状钉死：**任何**情况下没拿到明确原因
   * 都不能显示企业版。
   */
  const { renderPopover } = buildRouteBadge()
  const tree = renderPopover({ ...POPOVER_BASE, usage: null, ratio: 0.698, source: 'upstream', unknownReason: undefined })
  const text = textOf(tree)
  assert.doesNotMatch(text, /企业版/, 'source=upstream 不等于企业版')
  assert.match(text, /暂未取到用量/, '没给原因就是中性文案')
})

test('UsagePopover: total>0 但 used/remaining 为 null 也是未知（Number(null)===0 的陷阱）', () => {
  const { renderPopover } = buildRouteBadge()
  for (const usage of [
    { used: null, total: 3_000_000, remaining: null },
    { used: undefined, total: 3_000_000, remaining: 1_800_000 },
    { used: '1200000', total: 3_000_000, remaining: 1_800_000 },
    { used: 1_200_000, total: 3_000_000, remaining: null },
  ]) {
    const tree = renderPopover({ ...POPOVER_BASE, usage, ratio: 0.4 })
    const text = textOf(tree)
    assert.equal(meterOf(tree), undefined, `usage=${JSON.stringify(usage)}：半截载荷不画条`)
    assert.doesNotMatch(text, /剩余 0|剩余 null|剩余 undefined/, 'null 不能被 Number(null)===0 抹成 0')
    assert.doesNotMatch(tree.props['aria-label'], /已用/, '未知时 aria-label 里也不出百分比')
  }
})

test('UsagePopover: 已用占比写进 dialog 的可读名称（与徽标圆环同口径）；极矮视口限高可滚', () => {
  const { renderPopover } = buildRouteBadge()
  const tree = renderPopover({ ...POPOVER_BASE, usage: { used: 1, total: 3, remaining: 2 }, ratio: 1 / 3 })
  /**
   * `QuotaMeter` 没有 progressbar 语义；读屏器拿「已用 x%」的唯一出口是 dialog 的 aria-label。
   * 取整规则与圆环 tooltip 同一个 formatUsedPercent。
   */
  assert.equal(tree.props.role, 'dialog')
  assert.equal(tree.props['aria-label'], 'htbjs398 用量，已用 33%')
  assert.equal(tree.props.tabIndex, -1)
  assert.match(tree.props.style.maxHeight, /100vh - 24px/)
  assert.equal(tree.props.style.overflowY, 'auto')
})

/**
 * 1.0.14 实机第三次反馈的**根因**（比 word-break 更本质）：弹窗曾把首帧量到的 `offsetWidth`
 * 当固定像素写回 style。首帧用量还没到、显示的是「用量加载中…」，量到的是一个很窄的宽度；
 * 用量到了、文字变长，面板却已被锁死在那个窄值上，两行说明被迫折成「GLM-」/「5.4」。
 * ResizeObserver 也救不了：它触发后 `place()` 量到的仍是那个被锁死的宽。
 *
 * 修法：style 只写位置（left / top|bottom），**永不写 width**；宽度永远由 CSS 的
 * `max-content` 决定，贴边兜底由 `maxWidth` 实时保证。
 * 这条钉的就是「不再写 width」—— 否则下一次有人「顺手」把它加回来，实机折行就会复发。
 */
test('UsagePopover: 位置样式只写 left / top|bottom，永不写 width（宽度由 max-content 跟着内容走）', () => {
  const src = extractFunction('ModelRouteBadge')
  /** 定位结果的唯一应用点：`style: popPos === null ? {…} : {…}` 那个三元表达式。 */
  const applied = src.slice(src.indexOf('style: popPos === null'))
  const branch = applied.slice(0, applied.indexOf('arrowLeft: popPos'))
  assert.ok(branch.length > 0, '找到了 popPos 的应用点')
  /** 隐藏态：只有 visibility + 归零坐标。 */
  assert.match(branch, /\{\s*visibility:\s*'hidden',\s*left:\s*0,\s*top:\s*0\s*\}/, '首帧隐藏态不含 width')
  /** 已定位态：有 left、有 bottom 或 top，但没有 width。从「已定位」分支的 `{` 起切。 */
  const placed = branch.slice(branch.indexOf('? {') + 2, branch.lastIndexOf('},'))
  assert.match(placed, /left:\s*popPos\.left/, '写 left')
  assert.match(placed, /popPos\.placement === 'above' \? \{ bottom: popPos\.bottom \} : \{ top: popPos\.top \}/, '写 top|bottom')
  assert.doesNotMatch(placed, /width/, '不写 width（1.0.14 把首帧窄宽度锁死，导致实机折行）')
  /** 全函数里 `popPos.width` 已无引用：位置计算要用宽度，但计算结果不再写回 style。 */
  assert.doesNotMatch(src, /popPos\.width/, 'popPos.width 不再被读取')
})

test('QuotaMeter: 千分位只格式化真正的数字；null / 非数字原样输出（不能被抹成「剩余 0」）', () => {
  const { QuotaMeter } = buildPanel()
  const captionText = (props) => textOf(QuotaMeter(props).children[1])
  /** 真数字：加千分位，固定 en-US（逗号），不随浏览器语言变。 */
  assert.equal(captionText({ remaining: 100_000_000, total: 100_000_000, planName: 'GLM-5.4' }), '剩余 100,000,000/100,000,000 · GLM-5.4')
  assert.equal(captionText({ remaining: 7_876_044, total: 8_000_000, planName: null }), '剩余 7,876,044/8,000,000')
  /** 不满千位：不加逗号（与加千分位之前一字不差）。 */
  assert.equal(captionText({ remaining: 800, total: 2000, planName: null }), '剩余 800/2,000')
  /**
   * ⚠ 非数字原样输出。`Number(null) === 0` —— 如果千分位写成 `Number(x).toLocaleString()`，
   * 未知就会被抹成「剩余 0」（1.0.13 的事故形态）。
   */
  assert.equal(captionText({ remaining: null, total: 3_000_000, planName: null }), '剩余 null/3,000,000')
  assert.equal(captionText({ remaining: undefined, total: 3_000_000, planName: null }), '剩余 undefined/3,000,000')
  assert.equal(captionText({ remaining: '1200000', total: 3_000_000, planName: null }), '剩余 1200000/3,000,000', '字符串不转数字')
})

test('QuotaMeter: zsp-meter-caption-split 只在 splitCaption 时挂（设置页卡片不受影响）', () => {
  const { QuotaMeter } = buildPanel()
  const classesOf = (props) => QuotaMeter(props).children.slice(1).map((n) => n.props.className)
  const base = { remaining: 1_800_000, total: 3_000_000, planName: 'GLM-5.4' }
  /** 默认（设置页）：不挂 split class，仍是 `.zsp-muted` 原本的 word-break。 */
  for (const cls of classesOf(base)) {
    assert.equal(cls, 'zsp-muted zsp-meter-caption', '设置页说明不带 split class')
    assert.doesNotMatch(cls, /zsp-meter-caption-split/)
  }
  /** 弹窗：splitCaption === true 才挂；显式 false / 真值非 true 都不挂。 */
  for (const cls of classesOf({ ...base, splitCaption: true })) assert.match(cls, /zsp-meter-caption-split/)
  for (const v of [false, undefined, 1, 'yes']) {
    for (const cls of classesOf({ ...base, splitCaption: v })) assert.doesNotMatch(cls, /zsp-meter-caption-split/, `splitCaption=${String(v)}`)
  }
})

/**
 * 1.0.14 实机第二次反馈后**重写**的断言。旧版钉的是「照宿主上下文弹窗的皮」
 * （264 定宽 / 12px / 20 行高 / 灰字）—— 那正是弹窗与设置页卡片长得不一样的根源：
 * 用户要的是「与设置页账号卡片一模一样」，不是「与宿主弹窗同一个家族」。
 * 保留的只有「浮层」这一层含义（fixed / 层级 / 菜单面 / 阴影 / dialog 语义）。
 */
test('UsagePopover: 浮层壳（fixed / 菜单面 / prominent 阴影 / dialog），排版与设置页卡片同值', () => {
  const tree = renderPopoverFromSource()
  const s = tree.props.style
  assert.equal(s.position, 'fixed')
  assert.equal(s.zIndex, 1100, '与宿主弹窗同层级')
  assert.equal(s.border, 0)
  assert.match(s.borderRadius, /--dsw-radius-lg/)
  assert.match(s.background, /--dsw-specific-menu/, '菜单面 token')
  assert.equal(s.boxShadow, 'var(--dsw-elevation-prominent)')
  assert.equal(tree.props.role, 'dialog')
  assert.ok(typeof tree.props['aria-label'] === 'string' && tree.props['aria-label'].length > 0)
  /** 排版三项 = `.zsp-panel` 的值（设置页卡片从这里继承），不再是 12 / 20px / 灰。 */
  assert.equal(s.fontSize, '12.5px', '与 .zsp-panel 同值')
  assert.equal(s.lineHeight, '18px', '与 .zsp-panel 同值')
  assert.equal(s.color, 'var(--dsw-alias-label-primary)', '昵称是主文字色，不被弹窗壳染灰')
})

/**
 * 宽度不再写死 264（实机：说明文字被挤成两行，设置页是一行）。
 * 按内容撑开、与视口留边；上限 560 防止超长昵称 / 文案把浮层撑成整屏。
 */
test('UsagePopover: 宽度按内容撑开（不再写死 264），窄视口才收窄', () => {
  const s = renderPopoverFromSource().props.style
  assert.equal(s.width, 'max-content', '一行排完，不折行')
  assert.equal(s.maxWidth, 'min(560px, calc(100vw - 24px))', '两侧各留 12px，且不超过 560')
  assert.equal(s.padding, '12px 12px')
  assert.match(s.maxHeight, /100vh - 24px/)
  assert.equal(s.overflowY, 'auto')
})

/**
 * ⚠ 这是 1.0.14「弹窗没绿点、没进度条、名字不加粗」的**直接回归用例**。
 *
 * 根因：`UsagePopover` 经 Portal 挂到 `document.body`，脱离了设置页 `Panel` 那棵树，
 * 而 `CSS` 只在 `Panel` 里用 `<style>` 注入 —— class 名都在，规则一条都够不着。
 * 修法是弹窗自己把**同一个** `CSS` 常量再注入一次。本用例钉三件事：
 *   ① 弹窗树里有 `<style>`；
 *   ② 它的内容与源码里 `const CSS` **逐字相同**（不是手抄副本）；
 *   ③ `CSS` 里确实有绿点 / 加粗 / 进度条那几条规则（否则注入个空壳也过）。
 */
test('UsagePopover: 自带与设置页逐字相同的样式表（Portal 出了设置页的树，class 在规则够不着）', () => {
  const badge = buildRouteBadge()
  const tree = badge.renderPopover(POPOVER_BASE)
  const styleNodes = findAll(tree, (n) => n.type === 'style')
  assert.equal(styleNodes.length, 1, '弹窗里恰好一个 <style>')
  assert.equal(textOf(styleNodes[0]), badge.css, '内容与源码里的 CSS 常量逐字相同')
  assert.equal(badge.css, extractCssTemplate(), 'harness 注入的就是源码那份')
  assert.ok(badge.css.length > 1000, '不是空壳')
  /** ③ 实机丢的那三样，规则必须真的在里面。 */
  assert.match(badge.css, /\.zsp-dot\[data-on=true\]\{background:var\(--dsw-alias-state-success-primary\)\}/, '绿点')
  assert.match(badge.css, /\.zsp-name\{font-weight:600\}/, '加粗昵称')
  assert.match(badge.css, /\.zsp-bar\{[^}]*height:6px/, '进度条轨道')
  assert.match(badge.css, /\.zsp-bar>span\{[^}]*--dsw-alias-state-business-primary/, '进度条填充')
  assert.match(badge.css, /\.zsp-row\{[^}]*gap:8px/, '标题行间距')
  assert.match(badge.css, /\.zsp-meter\{[^}]*gap:4px/, '标题行与进度条的间距')
})

/**
 * 设置页 `Panel` 与弹窗用的是**同一个常量**：两处 `<style>` 的内容必须相等，
 * 否则「一模一样」只是口头承诺。
 */
test('UsagePopover 与设置页 Panel 注入的是同一份样式表', () => {
  const source = extractFunction('Panel')
  assert.match(source, /h\('style',\s*null,\s*CSS\)/, '设置页 Panel 注入 CSS')
  const popover = extractFunction('UsagePopover')
  assert.match(popover, /h\('style',\s*null,\s*CSS\)/, '弹窗注入的是同一个 CSS 常量（不是另抄一份）')
  /** 两处都没有「另写一份样式表」的迹象。 */
  assert.doesNotMatch(popover, /const\s+CSS2|POPOVER_CSS/, '不允许弹窗私有的样式表副本')
})

/**
 * 安全性：`CSS` 会被多注入一份到 `document.body`，所以它的**每一条**选择器都必须
 * 落在 `.zsp-` 命名空间内 —— 否则会碰到宿主或其它插件的元素。
 */
test('CSS：每条选择器都以 .zsp- 开头（弹窗多注入一份也碰不到宿主元素）', () => {
  const css = extractCssTemplate()
  /** 去掉注释（规则里有大段块注释，里面的文字不算选择器）。 */
  const stripped = css.replace(/\/\*[\s\S]*?\*\//g, '')
  const offenders = []
  for (const rawRule of stripped.split('}')) {
    const sel = rawRule.split('{')[0].trim()
    if (sel === '') continue
    /** @media / @keyframes 的头部与 keyframe 百分比不是元素选择器。 */
    if (/^@/.test(sel)) continue
    if (/^(\d+%|from|to)$/.test(sel)) continue
    for (const one of sel.split(',')) {
      const s = one.trim()
      if (s === '' || /^(\d+%|from|to)$/.test(s)) continue
      if (!/^\.zsp-/.test(s)) offenders.push(s)
    }
  }
  assert.deepEqual(offenders, [], `这些选择器不在 .zsp- 命名空间内：${offenders.join(' | ')}`)
})

/**
 * 弹窗两行说明「各自排完、不许折行」靠的就是这一条规则：`.zsp-muted` 自带
 * `word-break:break-word`（允许在任意位置硬断字，中文任意两字之间都可断），这里改回
 * `normal`，断行机会就只剩空格与「·」—— 优先于任何字宽、视口宽的确定性 CSS 行为。
 * `min-width:0` 保留：视口比一行还窄时允许干净地折（而不是像 nowrap 那样溢出弹窗）。
 *
 * 必须排在 `.zsp-muted` 之后 —— 同为单 class 选择器、同优先级，靠源码顺序取胜。
 */
test('CSS：.zsp-meter-caption-split 把 word-break 改回 normal，且排在 .zsp-muted 之后（弹窗两行说明不折行）', () => {
  const css = extractCssTemplate()
  const rule = /\.zsp-meter-caption-split\s*\{([^}]*)\}/.exec(css)
  assert.notEqual(rule, null, '规则存在')
  const decl = rule[1].replace(/\/\*[\s\S]*?\*\//g, '')
  assert.match(decl, /(^|;)\s*word-break:\s*normal\s*(;|$)/, 'word-break 改回 normal（覆盖 .zsp-muted 的 break-word）')
  assert.match(decl, /(^|;)\s*min-width:\s*0\s*(;|$)/, 'min-width:0 保留（窄视口仍可干净折行，不溢出）')
  assert.doesNotMatch(decl, /white-space:\s*nowrap/, '不是 nowrap（nowrap 在视口比一行窄时会溢出弹窗）')
  const iMuted = css.indexOf('.zsp-muted{')
  const iSplit = css.indexOf('.zsp-meter-caption-split{')
  assert.ok(iMuted >= 0 && iSplit > iMuted, '.zsp-meter-caption-split 排在 .zsp-muted 之后（同优先级靠顺序取胜）')
})

function renderPopoverFromSource() {
  return buildRouteBadge().renderPopover({ nickname: 'a', usage: { used: 1, total: 2, remaining: 1 }, ratio: 0.5, style: {} })
}

/** 让徽标进入「选中本插件模型」的状态：钉定栏位最简单，provider 里带账号 id。 */
const PINNED_SELECTION = { provider: 'zcode-start-plan-acct-acc-1', model: 'glm-5.4' }
const ROUTING_OK = {
  ok: true,
  lastRouted: null,
  preview: null,
  accounts: [
    {
      accountId: 'acc-1',
      nickname: 'htbjs398',
      index: 1,
      channel: 'bigmodel',
      enabled: true,
      usedRatio: 0.4,
      usage: { used: 1_200_000, total: 3_000_000, remaining: 1_800_000, planName: 'GLM-5.4', expiresAt: null },
      quota: { available: true, usable: true, expiresAt: null, source: 'balance', limited: false, expired: false, reason: null, riskBlocked: false },
    },
  ],
  selectionOrder: 'expiry',
  enabledCount: 1,
  totalCount: 1,
  model: 'glm-5.4',
  fetchedAt: Date.now(),
}

test('ModelRouteBadge: 点击徽标开关用量弹窗，显示的是徽标当前那个账号', () => {
  const badge = buildRouteBadge()
  const first = warmBadge(badge)
  const button = findAll(first, (n) => n.type === 'button' && n.props.className === 'zsp-route')[0]
  assert.ok(button, '徽标按钮存在')
  assert.equal(button.props['aria-expanded'], false, '初始未展开')
  assert.match(button.props.title, /点击查看用量/, 'tooltip 说明点击行为')
  assert.doesNotMatch(button.props.title, /点击立即刷新/, '旧文案已换：点击不再是刷新')
  assert.equal(findAll(first, (n) => n.props?.role === 'dialog').length, 0, '未点击时不渲染弹窗')

  /** 点一下 → 开。 */
  button.props.onClick()
  const opened = badge.render({ directory: fakeDirectory(PINNED_SELECTION) })
  const openedButton = findAll(opened, (n) => n.type === 'button' && n.props.className === 'zsp-route')[0]
  assert.equal(openedButton.props['aria-expanded'], true)
  assert.equal(openedButton.props['data-popover'], 'open')
  assert.equal(openedButton.props.title, undefined, '弹窗开着时不再叠 tooltip')
  const dialog = findAll(opened, (n) => n.props?.role === 'dialog')[0]
  assert.ok(dialog, '弹窗已渲染')
  assert.equal(dialog.props['aria-label'], 'htbjs398 用量，已用 40%', '已用占比给读屏器')
  const text = textOf(dialog)
  /** 内容与设置页账号卡片同款：标题行 + 原值 caption。 */
  assert.match(text, /htbjs398/)
  assert.match(text, /#1 · bigmodel/, '标题行带序号与渠道')
  assert.match(text, /剩余 1,800,000\/3,000,000 · GLM-5.4/, '进度条文案是原值，与设置页一字不差')
  assert.equal(openedButton.props['aria-haspopup'], 'dialog')

  /** 再点一下 → 关。 */
  openedButton.props.onClick()
  const closed = badge.render({ directory: fakeDirectory(PINNED_SELECTION) })
  assert.equal(findAll(closed, (n) => n.props?.role === 'dialog').length, 0)
  assert.equal(findAll(closed, (n) => n.type === 'button' && n.props.className === 'zsp-route')[0].props['aria-expanded'], false)
})

const badgeButton = (tree) => findAll(tree, (n) => n.type === 'button' && n.props.className === 'zsp-route')[0]
const dialogs = (tree) => findAll(tree, (n) => n.props?.role === 'dialog')

/**
 * 1.0.14 评审阻断项的回归：外部点击关闭的时序。
 *
 * 真实时序里，挂在 `document` **捕获**阶段的监听先于 React 在根容器派发的
 * `onPointerDown` 执行。旧实现靠「徽标 onPointerDown 置标记、监听里消费」，
 * 监听读到的永远是旧值 → 点徽标关不掉、点外面第一次被吞。
 * 现在监听直接问 `buttonRef.current.contains(target)`，不依赖任何时序。
 */
test('ModelRouteBadge: 外部点击关闭不依赖事件时序（点徽标能关、点外面第一次就关）', () => {
  const badge = buildRouteBadge()
  warmBadge(badge)
  badge.effects.reset()
  /** 每次都从**最新**渲染读开合状态：旧树的闭包里是旧值，拿它判断是同义反复。 */
  const rerender = () => badge.render({ directory: fakeDirectory(PINNED_SELECTION) })
  const expanded = () => badgeButton(rerender()).props['aria-expanded']
  /**
   * 模拟 React 的一次提交：事件 → setState → 重渲染 → 跑（deps 变化的）effect。
   * cleanup 由 harness 在下一轮自动跑，测试不用手动摘监听。
   */
  const click = () => {
    badgeButton(rerender()).props.onClick()
    rerender()
    badge.effects.flush()
  }

  assert.equal(badge.document.listenerCount('pointerdown'), 0, '没开就不挂监听')

  click()
  assert.equal(expanded(), true, '点一下 → 开')
  assert.equal(badge.document.listenerCount('pointerdown'), 1, '开着才挂外部点击监听')
  assert.equal(badge.document.listenerCount('keydown'), 1)
  assert.equal(badge.window.listenerCount('scroll'), 1, '开着才挂滚动重定位（挂 window 捕获阶段）')

  /** 徽标自身的 pointerdown：捕获监听先跑，不能把它当「外部」关掉。 */
  badge.document.dispatch('pointerdown', { target: badge.fakeButton })
  assert.equal(expanded(), true, '点在徽标上：捕获监听先跑，没把它当外部关掉')

  /** 真实时序：pointerdown 之后 React 才派发 click → 关。 */
  click()
  assert.equal(expanded(), false, '点徽标 → 关')
  assert.equal(badge.document.listenerCount('pointerdown'), 0, '关了就摘监听')
  assert.equal(badge.window.listenerCount('scroll'), 0)

  /** 再开。 */
  click()
  assert.equal(expanded(), true)
  /** 点**面板内**（刷新按钮）不算外部。 */
  const inner = badge.element('refresh')
  badge.fakePanel.inside.add(inner)
  badge.document.dispatch('pointerdown', { target: inner })
  assert.equal(expanded(), true, '点面板内部不关')
  /** 点外面：第一次就关（旧实现第一次被吞）。 */
  badge.document.dispatch('pointerdown', { target: badge.element('outside') })
  assert.equal(expanded(), false, '点外面第一次就关')
})

test('ModelRouteBadge: Escape 关闭；焦点进面板、关闭还给徽标', () => {
  const badge = buildRouteBadge()
  const first = warmBadge(badge)
  badge.effects.reset()
  badgeButton(first).props.onClick()
  badge.render({ directory: fakeDirectory(PINNED_SELECTION) })
  badge.effects.flush()
  let stopped = 0
  badge.document.dispatch('keydown', { key: 'Escape', stopPropagation: () => { stopped += 1 } })
  assert.equal(stopped, 1, 'Escape 不再冒泡给宿主（否则宿主也会处理）')
  assert.equal(badgeButton(badge.render({ directory: fakeDirectory(PINNED_SELECTION) })).props['aria-expanded'], false)
})

test('ModelRouteBadge: 打开时焦点进面板，关闭后还给徽标', () => {
  const badge = buildRouteBadge()
  const first = warmBadge(badge)
  badge.effects.reset()
  badgeButton(first).props.onClick()
  badge.render({ directory: fakeDirectory(PINNED_SELECTION) })
  badge.effects.flush()
  assert.equal(badge.document.activeElement, badge.fakePanel, 'Portal 在 body 末尾，焦点主动移进对话框')
  badgeButton(badge.render({ directory: fakeDirectory(PINNED_SELECTION) })).props.onClick()
  badge.render({ directory: fakeDirectory(PINNED_SELECTION) })
  badge.effects.flush()
  assert.equal(badge.document.activeElement, badge.fakeButton, '关闭后焦点回徽标，不落在已移除的节点上')

  /** 外部点击把焦点拿走时不抢：cleanup 只在焦点还在面板内时才还。 */
  badgeButton(badge.render({ directory: fakeDirectory(PINNED_SELECTION) })).props.onClick()
  badge.render({ directory: fakeDirectory(PINNED_SELECTION) })
  badge.effects.flush()
  badge.document.dispatch('pointerdown', { target: { name: 'outside-input' } })
  badge.render({ directory: fakeDirectory(PINNED_SELECTION) })
  const elsewhere = { name: 'elsewhere' }
  badge.document.activeElement = elsewhere
  badge.effects.flush()
  assert.equal(badge.document.activeElement, elsewhere, '焦点已被用户移到别处，不抢回')
})

test('ModelRouteBadge: 打开弹窗只多一次 /routing 读，关闭后监听全摘', () => {
  const badge = buildRouteBadge()
  warmBadge(badge)
  badge.effects.reset()
  badge.fetchCalls.length = 0
  badgeButton(badge.render({ directory: fakeDirectory(PINNED_SELECTION) })).props.onClick()
  badge.effects.flush()
  /**
   * flush 会重跑轮询 effect（1 次）；打开时 `checkNow` 再读 1 次（onClick 里同步发，
   * 不经 effect 队列）。= 「打开只比平时多 1 次读」，不会连发。
   */
  assert.equal(badge.fetchCalls.length, 2, '轮询 1 + 打开 1')
  assert.ok(badge.fetchCalls.every((call) => /\/routing(\?|$)/.test(call.url)), '只读 /routing，不碰别的接口')
  assert.equal(badge.document.listenerCount('pointerdown'), 0)
  assert.equal(badge.document.listenerCount('keydown'), 0)
  assert.equal(badge.window.listenerCount('resize'), 0)
  assert.equal(badge.window.listenerCount('scroll'), 0)
})

/** 先喂 `/routing`，再渲染到数据落地（首次渲染定位 slot → 写入 → 下一次渲染可见）。 */
function warmBadge(badge, routing = ROUTING_OK) {
  badge.render({ directory: fakeDirectory(PINNED_SELECTION) })
  badge.feedRouting(routing)
  return badge.render({ directory: fakeDirectory(PINNED_SELECTION) })
}

/** 渲染一次 → 点徽标 → 再渲染（假 React 里 state 更新后要重渲染才看得到）。 */
function openBadge(badge) {
  warmBadge(badge)
  badgeButton(badge.render({ directory: fakeDirectory(PINNED_SELECTION) })).props.onClick()
  return badge.render({ directory: fakeDirectory(PINNED_SELECTION) })
}

test('ModelRouteBadge: 弹窗首帧隐藏（位置由 effect 量出来前不闪现在视角角落）', () => {
  const tree = openBadge(buildRouteBadge())
  /** 假 React 里 buttonRef.current 永远是 null → place() 早退 → popPos 保持 null。 */
  assert.equal(dialogs(tree)[0].props.style.visibility, 'hidden')
})

test('ModelRouteBadge: 有 react-dom 时 Portal 到 document.body，否则降级为卡片内渲染', () => {
  /** ① Portal：记下 target，返回一个带标记的节点。 */
  const calls = []
  const portaled = buildRouteBadge({
    createPortal: (node, target) => {
      calls.push(target)
      return { type: 'portal', props: {}, children: [node] }
    },
  })
  const t2 = openBadge(portaled)
  assert.equal(findAll(t2, (n) => n.type === 'portal').length, 1, '走了 Portal')
  assert.equal(calls.length, 1)
  assert.deepEqual(calls[0], {}, '目标 = document.body')

  /** ② 降级：没有 createPortal → 弹窗仍是 wrapper 的子节点。 */
  const plain = buildRouteBadge()
  const p2 = openBadge(plain)
  assert.equal(findAll(p2, (n) => n.type === 'portal').length, 0)
  assert.equal(dialogs(p2).length, 1, '降级路径弹窗照常渲染')
})

test('ModelRouteBadge: 用量弹窗的 hooks 在早退之前（取消选中不会多/少调 hook）', () => {
  const src = extractFunction('ModelRouteBadge')
  /**
   * 用 `lastIndexOf`：弹窗那组 hook 的注释里也引用了这句早退，
   * 第一个命中落在注释上，不是代码。
   */
  const earlyReturn = src.lastIndexOf('if (!mine) return null')
  assert.ok(earlyReturn > 0)
  const head = src.slice(0, earlyReturn)
  for (const hook of ['useState(false)', 'useState(null)', 'useRef(null)', 'useCallback', 'useEffect']) {
    assert.ok(head.includes(hook), `弹窗相关 ${hook} 必须在早退之前`)
  }
  /** 徽标既在「选中」也在「未选中」时渲染，两条路径 hook 数必须一致。 */
  const badge = buildRouteBadge()
  badge.render({ directory: fakeDirectory(null) })
  const off = badge.hooksUsed()
  badge.render({ directory: fakeDirectory(PINNED_SELECTION) })
  const on = badge.hooksUsed()
  assert.ok(on > 0, '选中时至少要有 hook（否则计数器没接上）')
  assert.equal(off, on, `未选中(${off}) 与选中(${on}) 的 hook 数必须相等`)
})

/**
 * 0.9.9 事故的两层正防御（workbuddy 同款），必须在源码里成立：
 * 少任何一层，一次注册失败就能把整个配置页带走。
 */
test('RouteBadge 注册：modelDirectories 走延迟注入 + 每次贡献都有 guard', () => {
  /** ① 硬 inject 里只有 slots —— 多一个缺席服务就会让整个 fiber 挂起。 */
  const injectLine = /inject:\s*\[([^\]]*)\]/.exec(SOURCE)
  assert.notEqual(injectLine, null, '找不到 apply 返回的 inject 声明')
  assert.equal(injectLine[1].includes('modelDirectories'), false, 'modelDirectories 不能进硬 inject')

  /** ② 用 ctx.inject(['modelDirectories', 'remote', 'remote.session']) 延迟注入。 */
  assert.match(SOURCE, /ctx\.inject\(\s*\['modelDirectories'/, '必须走 ctx.inject 延迟注入')
  assert.match(SOURCE, /scope\.modelDirectories\?\.directoryFor\(sessionId\)/, '从 scope 取 directory')

  /**
   * ⚠ **必须一起声明 `remote` 与 `remote.session`**。
   *
   * `modelDirectories.directoryFor()` 内部要用 `sessions`/`remote`/
   * `remote.session`（它自己的 static inject），而宿主 ctx 是沙箱 façade，
   * 只挂本 fiber **声明过**的服务。少声明就会在调用时抛：
   *   `cannot get property "remote.session" without inject`
   * 这个错误发生在 inject props 回调里 → 徽标永不出现（实测踩过）。
   */
  const EXPECTED = "ctx.inject(['modelDirectories', 'remote', 'remote.session'],"
  assert.equal(
    SOURCE.includes(EXPECTED),
    true,
    `ctx.inject 必须同时声明 modelDirectories / remote / remote.session；找不到：${EXPECTED}`,
  )

  /** ③ 贡献被 guard 包住，防止抛错打断整个 bundle 的 apply。 */
  assert.match(SOURCE, /function guardContribution/, '必须有 guardContribution')
  assert.match(SOURCE, /NOOP_DISPOSER/, '降级时返回空 disposer（slot 运行时需要）')
  const guarded = /guardContribution\(\s*'model route badge'/.test(SOURCE)
  assert.equal(guarded, true, '注册必须包在 guardContribution 里')

  /**
   * ④ `inject` 回调自己也要吞异常：它**每次渲染都被调用**
   * （`directoryFor` 在会话作用域未就绪/子代理会话上会抛），
   * 抛一次就整块渲染崩掉 → 徽标永远不出现。
   */
  assert.match(SOURCE, /model directory lookup failed/, 'inject 回调内必须 try/catch')
  const injectCallback = /inject:\s*\(sessionId\)\s*=>\s*\{([\s\S]{0,600}?)\n\s*\},/.exec(SOURCE)
  assert.notEqual(injectCallback, null, '找不到 slot 注册的 inject 回调')
  assert.match(injectCallback[1], /try\s*\{/, 'inject 回调体必须是 try 包裹的')
  assert.match(injectCallback[1], /return \{\}/, '失败时返回空 props 而不是抛出')
})
