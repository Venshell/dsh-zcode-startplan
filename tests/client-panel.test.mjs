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
    useEffect: () => {
      hookCount += 1
    },
    useRef: (initial) => {
      const i = hookCount
      hookCount += 1
      if (slots[i] === undefined) slots[i] = { value: initial }
      return { current: slots[i].value }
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
  }
}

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
  assert.match(text, /剩余 7876044\/8000000/)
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
  assert.match(text, /剩余 7876044\/8000000/)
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
  assert.match(text, /剩余 800\/2000/, '第一桶自己的数值')
  assert.match(text, /剩余 500\/1000/, '第二桶自己的数值')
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
const DECLARED_SHELL_SLOTS = new Set(['main', 'sidebar.panellist', 'shell.overlay'])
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

function buildRouteBadge() {
  /** uSES 桩：直接读快照（本组测的是「渲不渲染」，不是订阅时序）。 */
  const fakeReact = {
    ...FakeReact,
    useSyncExternalStore: (subscribe, getSnapshot) => {
      FakeReact.useState(0)
      return getSnapshot()
    },
  }
  const code = `
    const h = React.createElement
    const { useState, useRef, useCallback, useEffect } = React
    const API = '/api/zcode-start-plan'
    const ROUTING_POLL_MS = 2000
    const PROVIDER_PREFIX = 'zcode-start-plan'
    const useSyncExternalStore = React.useSyncExternalStore
    ${extractFunction('ModelRouteBadge')}
    return { ModelRouteBadge }
  `
  const mod = new Function('React', code)(fakeReact)
  return {
    render: (props) => resolve(mod.ModelRouteBadge(props), fakeReact),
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