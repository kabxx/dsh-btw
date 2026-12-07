import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { inject, makeController, makeSource, mountClient, observeSpeech } from '../src/client/index.js'
import { applyThreadEvent, applyReply, parseSessionId, parseTurn } from '../src/shared/wire.js'
import { contextReading, createCompositionGuard, createThreadScrollFollower, createViews, formatMessageTime, formatTokenCount, isFollowupSubmitKey, markdownContainmentProps, mountStyles, orderHistory, sameUsageAuditProps, styleId, styles as btwStyles, summarizeUsage, turnCacheRatio, turnContainmentProps, watchCard } from '../src/client/views.js'
import zh from '../locale/zh.json' with { type: 'json' }
import en from '../locale/en.json' with { type: 'json' }

test('offscreen containment targets settled BTW turns, compact blocks, and tables without dead ChatView selectors', () => {
  assert.deepEqual(markdownContainmentProps(true), {})
  assert.deepEqual(markdownContainmentProps(false), { 'data-btw-render-settled': 'true' })
  assert.deepEqual(turnContainmentProps(true, false), {})
  assert.deepEqual(turnContainmentProps(false, true), {})
  assert.deepEqual(turnContainmentProps(true, true), {})
  assert.deepEqual(turnContainmentProps(false, false), { 'data-btw-turn-settled': 'true' })

  assert.match(btwStyles, /@supports \(content-visibility: auto\) and \(overflow-clip-margin: 1px\)/)
  assert.match(btwStyles, /\.dsh-btw-turn\[data-btw-turn-settled='true'\]\s*\{\s*content-visibility: auto;\s*contain-intrinsic-size: auto 360px;\s*overflow-clip-margin: 3em;\s*\}/)
  assert.match(btwStyles, /\.dsh-btw-markdown\[data-btw-render-settled='true'\] \[data-markdown-variant='compact'\] > :is\(p, h1, h2, h3, h4, h5, h6, \.katex-display, blockquote, ul, ol\)/)
  assert.match(btwStyles, /\.dsh-btw-markdown\[data-btw-render-settled='true'\] \[data-markdown-variant='compact'\] > section\[data-footnotes\] > ol/)
  assert.match(btwStyles, /@supports \(content-visibility: auto\) and \(overflow-clip-margin: 1px\) and selector\(:has\(\*\)\)/)
  assert.match(btwStyles, /\.dsh-btw-markdown\[data-btw-render-settled='true'\] \[data-markdown-variant='compact'\] > div\[class\]:has\(> table\)\s*\{\s*content-visibility: auto;\s*contain-intrinsic-size: auto 120px;\s*overflow-clip-margin: 2em;\s*\}/)
  assert.doesNotMatch(btwStyles, /conversation\.chat\.markdown\.fence/)
  assert.doesNotMatch(btwStyles, /\.md-table-wide/)
  assert.doesNotMatch(btwStyles, /\.md-code-block/)

  const containmentRules = [...btwStyles.matchAll(/([^{}]+)\{\s*content-visibility: auto;/gu)]
  assert.equal(containmentRules.length, 3)
})

test('mountStyles injects one shared head stylesheet and handles overlapping remounts cleanly', () => {
  const nodes = []
  const doc = {
    head: {
      appendChild(node) {
        node.parentNode = this
        nodes.push(node)
        return node
      },
      removeChild(node) {
        const index = nodes.indexOf(node)
        if (index !== -1) nodes.splice(index, 1)
        node.parentNode = null
        return node
      },
    },
    createElement(tag) { return { tagName: tag, id: '', textContent: '', parentNode: null } },
    getElementById(id) { return nodes.find(node => node.id === id) ?? null },
  }
  const disposeFirst = mountStyles(doc)
  assert.equal(nodes.length, 1)
  assert.equal(nodes[0].id, styleId)
  assert.equal(nodes[0].textContent, btwStyles)

  const disposeSecond = mountStyles(doc)
  assert.equal(nodes.length, 1)
  disposeFirst()
  assert.equal(nodes.length, 1)
  disposeSecond()
  assert.equal(nodes.length, 0)
})

test('thread scroll follower survives content-visibility growth and respects user scroll', () => {
  const follower = createThreadScrollFollower(42)
  const scroller = { scrollTop: 0, scrollHeight: 2000, clientHeight: 600 }
  follower.sync(scroller)
  assert.equal(scroller.scrollTop, 1400)
  assert.equal(follower.following, true)

  // Offscreen settled blocks expand after initial pin; a queued scroll event at the old offset must not drop follow.
  scroller.scrollHeight = 2600
  assert.equal(follower.onScroll(scroller), true)
  follower.sync(scroller)
  assert.equal(scroller.scrollTop, 2000)

  // Fractional DPR clamping within 1px does not churn scrollTop or lose follow.
  scroller.scrollTop = 1999.2
  follower.sync(scroller)
  assert.equal(scroller.scrollTop, 1999.2)
  assert.equal(follower.onScroll(scroller), true)

  // User scrolls up away from the floor; later growth must not pull them back down.
  scroller.scrollTop = 1800
  assert.equal(follower.onScroll(scroller), false)
  scroller.scrollHeight = 2900
  follower.sync(scroller)
  assert.equal(scroller.scrollTop, 1800)

  // User returns near bottom, or explicitly submits a follow-up (pin).
  scroller.scrollTop = 2270
  assert.equal(follower.onScroll(scroller), true)
  scroller.scrollTop = 1200
  assert.equal(follower.onScroll(scroller), false)
  follower.pin(scroller)
  assert.equal(follower.following, true)
  assert.equal(scroller.scrollTop, 2300)

  // User scrolls to top (scrollTop = 0); partial height growth keeps follow disabled,
  // collapsing/hiding (clientHeight = 0) keeps follow disabled, and expanding until all
  // content fits (maxTop <= 1) restores follow so later streaming stays pinned.
  scroller.scrollHeight = 900
  scroller.clientHeight = 600
  scroller.scrollTop = 0
  assert.equal(follower.onScroll(scroller), false)

  scroller.clientHeight = 700
  follower.sync(scroller)
  assert.equal(follower.following, false)
  assert.equal(scroller.scrollTop, 0)

  scroller.clientHeight = 0
  scroller.scrollHeight = 0
  follower.sync(scroller)
  assert.equal(follower.following, false)

  scroller.scrollHeight = 900
  scroller.clientHeight = 1000
  follower.sync(scroller)
  assert.equal(follower.following, true)

  scroller.scrollHeight = 1250
  follower.sync(scroller)
  assert.equal(scroller.scrollTop, 250)
})

test('sameUsageAuditProps ignores streaming-only turn changes and updates on settled changes', () => {
  const settled0 = { question: 'q0', reply: 'a0', status: 'completed', createdAt: 1, finishedAt: 2 }
  const streaming1 = { question: 'q1', reply: 'a', status: 'generating', createdAt: 3 }
  const streaming2 = { question: 'q1', reply: 'ab', status: 'generating', createdAt: 3 }
  const settled1 = { question: 'q1', reply: 'ab', status: 'completed', createdAt: 3, finishedAt: 4 }
  const base = { turns: [settled0, streaming1], contextSample: null, performanceUsage: 'detailed', t: k => k, language: 'en' }

  assert.equal(sameUsageAuditProps(base, { ...base, turns: [settled0, streaming2] }), true)
  assert.equal(sameUsageAuditProps(base, { ...base, turns: [settled0] }), true)
  assert.equal(sameUsageAuditProps(base, { ...base, turns: [settled0, settled1] }), false)
  assert.equal(sameUsageAuditProps(base, { ...base, turns: [{ ...settled0 }, streaming2] }), false)
  assert.equal(sameUsageAuditProps(base, { ...base, contextSample: { estimatedTokens: 10, contextWindow: 100 } }), false)
})

function createMiniReact({ memoStats = new Map(), onHostElement } = {}) {
  const shallowEqual = (left, right) => {
    if (Object.is(left, right)) return true
    if (!left || !right || typeof left !== 'object' || typeof right !== 'object') return false
    const leftKeys = Object.keys(left)
    const rightKeys = Object.keys(right)
    if (leftKeys.length !== rightKeys.length) return false
    return leftKeys.every(key => Object.hasOwn(right, key) && Object.is(left[key], right[key]))
  }
  const MEMO = Symbol('memo')
  const FRAGMENT = Symbol('fragment')
  let nextId = 0
  const slots = new Map()
  let activePath = ''
  let hookIndex = 0
  let pendingEffects = []
  let rootRenderer = null
  const dirtySelf = new Set()

  function hasDirtyDescendant(path) {
    for (const dirty of dirtySelf) {
      if (dirty !== path && dirty.startsWith(path) && ['/', '.', '['].includes(dirty[path.length])) return true
    }
    return false
  }

  function useHook(init) {
    let state = slots.get(activePath)
    if (!state) {
      state = { hooks: [] }
      slots.set(activePath, state)
    }
    const index = hookIndex++
    if (!(index in state.hooks)) state.hooks[index] = init()
    return { state, index }
  }

  const React = {
    Fragment: FRAGMENT,
    createElement(type, props, ...children) {
      return { type, props: { ...(props ?? {}), ...(children.length ? { children: children.length === 1 ? children[0] : children } : {}) } }
    },
    memo(type, areEqual) { return { $$typeof: MEMO, type, areEqual } },
    useState(initial) {
      const path = activePath
      const { state, index } = useHook(() => typeof initial === 'function' ? initial() : initial)
      const set = value => {
        const next = typeof value === 'function' ? value(state.hooks[index]) : value
        if (Object.is(next, state.hooks[index])) return
        state.hooks[index] = next
        dirtySelf.add(path)
        rootRenderer?.()
      }
      return [state.hooks[index], set]
    },
    useRef(initial) { return useHook(() => ({ current: initial })).state.hooks[hookIndex - 1] },
    useId() { return useHook(() => `id-${++nextId}`).state.hooks[hookIndex - 1] },
    useMemo(factory, deps) {
      const { state, index } = useHook(() => ({ deps: undefined, value: undefined }))
      const slot = state.hooks[index]
      if (!slot.deps || !deps || deps.length !== slot.deps.length || deps.some((value, i) => !Object.is(value, slot.deps[i]))) {
        slot.deps = deps
        slot.value = factory()
      }
      return slot.value
    },
    useCallback(fn, deps) { return React.useMemo(() => fn, deps) },
    useEffect(fn, deps) {
      const { state, index } = useHook(() => ({ deps: undefined, cleanup: undefined }))
      const slot = state.hooks[index]
      const changed = !slot.deps || !deps || deps.length !== slot.deps.length || deps.some((value, i) => !Object.is(value, slot.deps[i]))
      if (changed) {
        slot.deps = deps
        pendingEffects.push(() => {
          slot.cleanup?.()
          slot.cleanup = fn()
        })
      }
    },
    useLayoutEffect(fn, deps) { React.useEffect(fn, deps) },
    useSyncExternalStore(subscribe, getSnapshot) {
      const [, bump] = React.useState(0)
      const snap = getSnapshot()
      const snapRef = React.useRef(snap)
      snapRef.current = snap
      React.useEffect(() => subscribe(() => {
        const next = getSnapshot()
        if (!Object.is(next, snapRef.current)) bump(value => value + 1)
      }), [subscribe])
      return snap
    },
  }

  function renderNode(element, path, parentRendered) {
    if (element == null || typeof element === 'boolean' || typeof element === 'string' || typeof element === 'number') return element
    if (Array.isArray(element)) return element.map((child, index) => renderNode(child, `${path}[${index}]`, parentRendered))
    if (element.type === FRAGMENT) return renderNode(element.props.children, `${path}.f`, parentRendered)
    if (typeof element.type === 'string') {
      assert.notEqual(element.type, 'style', 'Dock and Pane should not render inline <style> tags')
      onHostElement?.(element, path)
      return { type: element.type, props: element.props, children: renderNode(element.props.children, `${path}.${element.type}`, parentRendered) }
    }
    const isMemo = element.type?.$$typeof === MEMO
    const fn = isMemo ? element.type.type : element.type
    const keySuffix = element.props?.key !== undefined ? `#${element.props.key}` : ''
    const nodePath = `${path}/${fn?.name || 'anon'}${keySuffix}`
    const record = slots.get(`${nodePath}:node`)
    const selfDirty = dirtySelf.has(nodePath)
    const childDirty = hasDirtyDescendant(nodePath)
    const compare = isMemo && typeof element.type.areEqual === 'function' ? element.type.areEqual : shallowEqual
    const propsChanged = !record || !compare(record.props, element.props)
    const mustRun = !record || selfDirty || (parentRendered && (!isMemo || propsChanged))
    if (!mustRun) {
      if (!childDirty) return record.tree
      const tree = renderNode(record.rendered, nodePath, false)
      record.tree = tree
      return tree
    }
    const name = fn?.name || 'anon'
    memoStats.set(name, (memoStats.get(name) ?? 0) + 1)
    activePath = nodePath
    hookIndex = 0
    const rendered = fn(element.props)
    const tree = renderNode(rendered, nodePath, true)
    slots.set(`${nodePath}:node`, { props: element.props, rendered, tree })
    return tree
  }

  function mount(renderRoot) {
    let tree
    let rootElement
    const run = (full = false) => {
      pendingEffects = []
      if (full || !rootElement) rootElement = renderRoot()
      tree = renderNode(rootElement, 'root', full || !tree)
      dirtySelf.clear()
      const effects = pendingEffects
      pendingEffects = []
      for (const effect of effects) effect()
    }
    rootRenderer = () => run(false)
    run(true)
    return {
      get tree() { return tree },
      rerender: () => run(true),
      unmount() {
        for (const [key, slot] of slots.entries()) {
          if (key.endsWith(':node')) continue
          for (const hook of slot.hooks) hook?.cleanup?.()
        }
        slots.clear()
      },
    }
  }
  return { React, mount, memoStats }
}

function findNodes(node, predicate) {
  if (!node || typeof node !== 'object') return []
  if (Array.isArray(node)) return node.flatMap(child => findNodes(child, predicate))
  const self = predicate(node) ? [node] : []
  return [...self, ...findNodes(node.children, predicate)]
}

test('typing drafts, streaming replies, and unrelated snapshots do not re-render settled BTW turns', async () => {
  const prevWindow = globalThis.window
  const prevDocument = globalThis.document
  globalThis.window = { addEventListener() {}, removeEventListener() {} }
  globalThis.document = { addEventListener() {}, removeEventListener() {}, visibilityState: 'visible' }
  try {
  const { React, mount, memoStats } = createMiniReact()
  const { Pane } = createViews(React)
  const ctx = harness()
  let emitThread
  ctx.remote.btw.contextCapacity = async () => ({ ok: true, value: { contextWindow: 100000, estimatedTokens: 1000 } })
  ctx.remote.$stream = ({ open }) => {
    const controller = new AbortController()
    open(controller.signal)
    return {
      signal: controller.signal,
      dispose: async () => controller.abort(),
      [Symbol.asyncIterator]() {
        let queue = []
        let waiter
        emitThread = value => {
          const item = { value, accept() {} }
          if (waiter) { const resolve = waiter; waiter = null; resolve({ value: item, done: false }) }
          else queue.push(item)
        }
        return {
          next() {
            if (queue.length) return Promise.resolve({ value: queue.shift(), done: false })
            return new Promise(resolve => { waiter = resolve })
          },
        }
      },
    }
  }
  ctx.remote.btw.watchThread = () => {}
  ctx.remote.btw.submitCreate = async (_session, question) => ({
    ok: true,
    value: { id: 'btw-00000000-0000-0000-0000-000000000002', sessionId: 'main', question, createdAt: 10, updatedAt: 10, version: 1, turns: [{ question, reply: '', status: 'generating', createdAt: 10 }] },
  })
  const controller = makeController(ctx)
  controller.openDetail('main', 'btw-00000000-0000-0000-0000-000000000001')
  const tab = ctx.sidebarRight.active()

  const markdownCalls = []
  const userCalls = []
  const renderFactorySlot = (name, props) => {
    if (name === 'conversation.chat.reasoning.content') markdownCalls.push({ text: props.text, running: props.running })
    if (name === 'conversation.chat.user.content') userCalls.push(props.content)
    return React.createElement('div', { 'data-factory': name }, props.text ?? props.content?.text ?? '')
  }
  const useTabInfo = () => ({ tab })
  const t = key => key

  const mounted = mount(() => React.createElement(Pane, {
    controller, sessionId: 'main', t, renderFactorySlot, language: 'en', useTabInfo,
  }))

  const turn0 = { question: 'q0', reply: 'a0 $$x^2$$', status: 'completed', createdAt: 1, finishedAt: 2 }
  const turn1 = { question: 'q1', reply: 'a1', status: 'generating', createdAt: 3 }
  emitThread({
    kind: 'snapshot',
    detail: { id: 'btw-00000000-0000-0000-0000-000000000001', sessionId: 'main', question: 'q0', createdAt: 1, updatedAt: 3, version: 1, turns: [turn0, turn1] },
  })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(markdownCalls.length, 2)
  assert.equal(userCalls.length, 2)
  const beforeTyping = {
    thread: memoStats.get('Thread') ?? 0,
    turns: memoStats.get('ThreadTurn') ?? 0,
    users: userCalls.length,
    markdown: markdownCalls.length,
    audit: memoStats.get('UsageAudit') ?? 0,
  }

  // Typing in the follow-up composer must not re-render Thread, historical turns, or UsageAudit.
  controller.setDraft('main', 'btw-00000000-0000-0000-0000-000000000001', 'h')
  controller.setDraft('main', 'btw-00000000-0000-0000-0000-000000000001', 'he')
  controller.setDraft('main', 'btw-00000000-0000-0000-0000-000000000001', 'hello')
  assert.equal(memoStats.get('Thread') ?? 0, beforeTyping.thread)
  assert.equal(memoStats.get('ThreadTurn') ?? 0, beforeTyping.turns)
  assert.equal(userCalls.length, beforeTyping.users)
  assert.equal(markdownCalls.length, beforeTyping.markdown)
  assert.equal(memoStats.get('UsageAudit') ?? 0, beforeTyping.audit)

  // Streaming deltas on turn 1 must only re-render turn 1's Reply/Markdown, never turn 0, any UserMessage, or UsageAudit.
  emitThread({
    kind: 'change', version: 2, updatedAt: 4, firstTurn: 2, turns: [],
    reply: { offset: 2, text: ' + delta', status: 'generating' },
  })
  emitThread({
    kind: 'change', version: 3, updatedAt: 4, firstTurn: 2, turns: [],
    reply: { offset: 10, text: '2', status: 'generating' },
  })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(memoStats.get('ThreadTurn'), beforeTyping.turns + 2)
  assert.equal(userCalls.length, beforeTyping.users)
  assert.equal(markdownCalls.length, beforeTyping.markdown + 2)
  assert.equal(memoStats.get('UsageAudit'), beforeTyping.audit)
  assert.deepEqual(markdownCalls.at(-1), { text: 'a1 + delta2', running: true })

  // Completing turn 1 must refresh UsageAudit (and reloaded context) while keeping settled turn 0 untouched.
  emitThread({
    kind: 'change', version: 4, updatedAt: 5, firstTurn: 2, turns: [],
    reply: { offset: 11, text: '', status: 'completed', finishedAt: 5, usage: { inputTokens: 10, outputTokens: 20 } },
  })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(memoStats.get('ThreadTurn'), beforeTyping.turns + 3)
  assert.equal(userCalls.length, beforeTyping.users)
  assert.ok(memoStats.get('UsageAudit') > beforeTyping.audit)

  // Verify rendered tree marks turn 0 settled at turn level, but not latest turn 1.
  const findTurns = node => {
    if (!node || typeof node !== 'object') return []
    if (Array.isArray(node)) return node.flatMap(findTurns)
    const self = node.props?.className === 'dsh-btw-turn' ? [node] : []
    return [...self, ...findTurns(node.children)]
  }
  const turnNodes = findTurns(mounted.tree)
  assert.equal(turnNodes.length, 2)
  assert.equal(turnNodes[0].props['data-btw-turn-settled'], 'true')
  assert.equal(turnNodes[1].props['data-btw-turn-settled'], undefined)

  // Creating or dismissing an inline Dock card must not re-render an open Chat tab.
  const beforeCard = {
    openPane: memoStats.get('OpenPane') ?? 0,
    chat: memoStats.get('Chat') ?? 0,
    thread: memoStats.get('Thread') ?? 0,
  }
  await controller.createCard('main', 'unrelated card')
  controller.dismiss('main', 'btw-00000000-0000-0000-0000-000000000002')
  assert.equal(memoStats.get('OpenPane'), beforeCard.openPane)
  assert.equal(memoStats.get('Chat'), beforeCard.chat)
  assert.equal(memoStats.get('Thread'), beforeCard.thread)
  controller.dispose()
  } finally {
    if (prevWindow === undefined) delete globalThis.window
    else globalThis.window = prevWindow
    if (prevDocument === undefined) delete globalThis.document
    else globalThis.document = prevDocument
  }
})

test('submitting a follow-up in one split pane scrolls only that pane to the bottom', async () => {
  const prevWindow = globalThis.window
  const prevDocument = globalThis.document
  globalThis.window = { addEventListener() {}, removeEventListener() {} }
  globalThis.document = { addEventListener() {}, removeEventListener() {}, visibilityState: 'visible' }
  try {
    const scrollers = new Map()
    const { React, mount } = createMiniReact({
      onHostElement(element, path) {
        if (element.props?.className === 'dsh-btw-thread' && element.props?.ref) {
          let scroller = scrollers.get(path)
          if (!scroller) {
            scroller = { scrollTop: 0, scrollHeight: 1000, clientHeight: 400 }
            scrollers.set(path, scroller)
          }
          element.props.ref.current = scroller
        }
      },
    })
    const { Pane } = createViews(React)
    const ctx = harness()
    const emitters = []
    ctx.remote.btw.contextCapacity = async () => ({ ok: true, value: { contextWindow: 100000, estimatedTokens: 1000 } })
    ctx.remote.$stream = ({ open }) => {
      const abort = new AbortController()
      open(abort.signal)
      return {
        signal: abort.signal,
        dispose: async () => abort.abort(),
        [Symbol.asyncIterator]() {
          const queue = []
          let waiter
          const emit = value => {
            const item = { value, accept() {} }
            if (waiter) { const resolve = waiter; waiter = null; resolve({ value: item, done: false }) }
            else queue.push(item)
          }
          emitters.push(emit)
          return {
            next() {
              if (abort.signal.aborted) return Promise.resolve({ value: undefined, done: true })
              if (queue.length) return Promise.resolve({ value: queue.shift(), done: false })
              return new Promise(resolve => { waiter = resolve })
            },
          }
        },
      }
    }
    ctx.remote.btw.watchThread = () => {}
    const pendingFollowup = Promise.withResolvers()
    ctx.remote.btw.submitFollowup = () => pendingFollowup.promise

    const threadId = 'btw-00000000-0000-0000-0000-000000000010'
    const controller = makeController(ctx)
    controller.openDetail('main', threadId)
    const tabA = ctx.sidebarRight.active()
    ctx.sidebarRight.openTabIn('main', 'kabxx-btw', { paneId: 'right' })
    const tabB = ctx.sidebarRight.active()
    controller.navigate('main', tabB.id, threadId)
    ctx.sidebarRight.openTabIn('main', 'kabxx-btw', { paneId: 'bottom' })
    const tabC = ctx.sidebarRight.active()
    controller.navigate('main', tabC.id, threadId)

    const t = key => key
    const renderFactorySlot = (name, props) => React.createElement('div', { 'data-factory': name }, props.text ?? props.content?.text ?? '')
    const useTabA = () => ({ tab: tabA })
    const useTabB = () => ({ tab: tabB })
    const useTabC = () => ({ tab: tabC })

    const mounted = mount(() => React.createElement(React.Fragment, null,
      React.createElement(Pane, { key: 'a', controller, sessionId: 'main', t, renderFactorySlot, language: 'en', useTabInfo: useTabA }),
      React.createElement(Pane, { key: 'b', controller, sessionId: 'main', t, renderFactorySlot, language: 'en', useTabInfo: useTabB }),
      React.createElement(Pane, { key: 'c', controller, sessionId: 'main', t, renderFactorySlot, language: 'en', useTabInfo: useTabC }),
    ))

    const initial = {
      kind: 'snapshot',
      detail: {
        id: threadId, sessionId: 'main', question: 'q0', createdAt: 1, updatedAt: 2, version: 1,
        turns: [{ question: 'q0', reply: 'old answer', status: 'completed', createdAt: 1, finishedAt: 2 }],
      },
    }
    assert.equal(emitters.length, 3)
    for (const emit of emitters) emit(initial)
    await new Promise(resolve => setImmediate(resolve))

    const threads = findNodes(mounted.tree, node => node.props?.className === 'dsh-btw-thread')
    const forms = findNodes(mounted.tree, node => node.props?.className === 'dsh-btw-form')
    assert.equal(threads.length, 3)
    assert.equal(forms.length, 3)

    const [scrollerA, scrollerB, scrollerC] = threads.map(node => node.props.ref.current)
    assert.equal(scrollerA.scrollTop, 600)
    assert.equal(scrollerB.scrollTop, 600)
    assert.equal(scrollerC.scrollTop, 600)

    // Scroll pane A and pane B upward to inspect older content; leave pane C following at the bottom.
    scrollerA.scrollTop = 100
    threads[0].props.onScroll({ currentTarget: scrollerA })
    scrollerB.scrollTop = 200
    threads[1].props.onScroll({ currentTarget: scrollerB })

    // Submit follow-up from pane B only.
    controller.setDraft('main', threadId, 'new question')
    const latestForms = findNodes(mounted.tree, node => node.props?.className === 'dsh-btw-form')
    latestForms[1].props.onSubmit({ preventDefault() {} })

    const newTurn = { question: 'new question', reply: '', status: 'generating', createdAt: 5 }
    pendingFollowup.resolve({
      ok: true,
      value: { id: threadId, sessionId: 'main', updatedAt: 5, version: 2, turnIndex: 1, turn: newTurn },
    })
    await new Promise(resolve => setImmediate(resolve))

    // Submitting pane B jumps to bottom; pane A keeps its reading position and disables sending until turn 2 arrives.
    assert.equal(scrollerB.scrollTop, 600)
    assert.equal(scrollerA.scrollTop, 100)
    assert.equal(scrollerC.scrollTop, 600)
    const sendButtons = findNodes(mounted.tree, node => node.type === 'button' && node.props?.type === 'submit')
    assert.equal(sendButtons.length, 3)
    assert.equal(sendButtons[0].props.disabled, true)

    // Once the thread stream delivers the new turn, B and C follow the new height while A stays put.
    scrollerA.scrollHeight = 1400
    scrollerB.scrollHeight = 1400
    scrollerC.scrollHeight = 1400
    for (const emit of emitters) {
      emit({ kind: 'change', version: 2, updatedAt: 5, firstTurn: 1, turns: [newTurn] })
    }
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(scrollerA.scrollTop, 100)
    assert.equal(scrollerB.scrollTop, 1000)
    assert.equal(scrollerC.scrollTop, 1000)

    mounted.unmount()
    controller.dispose()
  } finally {
    if (prevWindow === undefined) delete globalThis.window
    else globalThis.window = prevWindow
    if (prevDocument === undefined) delete globalThis.document
    else globalThis.document = prevDocument
  }
})

test('the inline dock card streams incrementally via watchThread and pauses while collapsed', async () => {
  const prevWindow = globalThis.window
  const prevDocument = globalThis.document
  globalThis.window = { addEventListener() {}, removeEventListener() {} }
  globalThis.document = { addEventListener() {}, removeEventListener() {}, visibilityState: 'visible' }
  try {
    const { React, mount } = createMiniReact()
    const { Dock } = createViews(React)
    const ctx = harness()
    const streams = []
    ctx.remote.btw.watch = () => { throw new Error('DockCard must not use full-detail watch()') }
    ctx.remote.btw.watchThread = () => {}
    ctx.remote.$stream = ({ open }) => {
      const abort = new AbortController()
      open(abort.signal)
      const queue = []
      let waiter
      const entry = {
        signal: abort.signal,
        emit(value) {
          if (abort.signal.aborted) return
          const item = { value, accept() {} }
          if (waiter) { const resolve = waiter; waiter = null; resolve({ value: item, done: false }) }
          else queue.push(item)
        },
      }
      streams.push(entry)
      return {
        signal: abort.signal,
        dispose: async () => {
          abort.abort()
          if (waiter) { const resolve = waiter; waiter = null; resolve({ value: undefined, done: true }) }
        },
        [Symbol.asyncIterator]() {
          return {
            next() {
              if (abort.signal.aborted) return Promise.resolve({ value: undefined, done: true })
              if (queue.length) return Promise.resolve({ value: queue.shift(), done: false })
              return new Promise(resolve => { waiter = resolve })
            },
          }
        },
      }
    }

    const cardId = 'btw-00000000-0000-0000-0000-000000000020'
    ctx.remote.btw.submitCreate = async (_session, question) => ({
      ok: true,
      value: {
        id: cardId, sessionId: 'main', question, createdAt: 1, updatedAt: 1, version: 1,
        turns: [{ question, reply: '', status: 'generating', createdAt: 1 }],
      },
    })
    const controller = makeController(ctx)
    await controller.createCard('main', 'explain math')

    const t = key => key
    const renderFactorySlot = (name, props) => React.createElement('div', { 'data-factory': name }, props.text ?? '')
    const mounted = mount(() => React.createElement(Dock, {
      controller, sessionId: 'main', t, renderFactorySlot,
    }))

    assert.equal(streams.length, 1)
    assert.equal(streams[0].signal.aborted, false)

    // Snapshot + incremental deltas update the rendered card without full-text resends.
    streams[0].emit({
      kind: 'snapshot',
      detail: {
        id: cardId, sessionId: 'main', question: 'explain math', createdAt: 1, updatedAt: 1, version: 1,
        turns: [{ question: 'explain math', reply: '', status: 'generating', createdAt: 1 }],
      },
    })
    streams[0].emit({
      kind: 'change', version: 2, updatedAt: 2, firstTurn: 1, turns: [],
      reply: { offset: 0, text: 'Hello', status: 'generating' },
    })
    streams[0].emit({
      kind: 'change', version: 3, updatedAt: 3, firstTurn: 1, turns: [],
      reply: { offset: 5, text: ' world', status: 'generating' },
    })
    await new Promise(resolve => setImmediate(resolve))
    const markdownText = () => findNodes(mounted.tree, node => node.props?.['data-factory'] === 'conversation.chat.reasoning.content')[0]?.children
    assert.equal(markdownText(), 'Hello world')

    // Collapsing aborts the active watchThread stream immediately.
    const toggleButton = () => findNodes(mounted.tree, node => node.type === 'button' && node.props?.['aria-expanded'] !== undefined)[0]
    assert.equal(toggleButton().props['aria-expanded'], true)
    toggleButton().props.onClick()
    assert.equal(toggleButton().props['aria-expanded'], false)
    assert.equal(streams[0].signal.aborted, true)
    assert.equal(streams.length, 1)

    // Re-expanding opens a fresh watchThread stream; catching up to a settled snapshot closes it cleanly.
    toggleButton().props.onClick()
    assert.equal(toggleButton().props['aria-expanded'], true)
    assert.equal(streams.length, 2)
    assert.equal(streams[1].signal.aborted, false)

    streams[1].emit({
      kind: 'snapshot',
      detail: {
        id: cardId, sessionId: 'main', question: 'explain math', createdAt: 1, updatedAt: 5, version: 5,
        turns: [{ question: 'explain math', reply: 'Hello world!', status: 'completed', createdAt: 1, finishedAt: 5 }],
      },
    })
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(markdownText(), 'Hello world!')
    assert.equal(streams[1].signal.aborted, true)

    // A saveError keeps watching while expanded, pauses when collapsed, and stops once cleared.
    const card2Id = 'btw-00000000-0000-0000-0000-000000000021'
    ctx.remote.btw.submitCreate = async (_session, question) => ({
      ok: true,
      value: {
        id: card2Id, sessionId: 'main', question, createdAt: 6, updatedAt: 7, version: 2,
        turns: [{ question, reply: 'saved?', status: 'completed', createdAt: 6, finishedAt: 7, saveError: 'write-failure' }],
      },
    })
    await controller.createCard('main', 'second card')
    assert.equal(streams.length, 3)
    assert.equal(streams[2].signal.aborted, false)
    streams[2].emit({
      kind: 'snapshot',
      detail: {
        id: card2Id, sessionId: 'main', question: 'second card', createdAt: 6, updatedAt: 7, version: 2,
        turns: [{ question: 'second card', reply: 'saved?', status: 'completed', createdAt: 6, finishedAt: 7, saveError: 'write-failure' }],
      },
    })
    streams[2].emit({
      kind: 'change', version: 3, updatedAt: 8, firstTurn: 1, turns: [],
      reply: { offset: 6, text: '', status: 'completed', finishedAt: 8 },
    })
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(streams[2].signal.aborted, true)

    // watchCard rejects mismatched thread snapshots cleanly.
    let mismatchError
    const stopMismatch = watchCard({
      watchThread: (_s, _id, onNext) => {
        onNext({ kind: 'snapshot', detail: { id: 'wrong', sessionId: 'main', version: 1, turns: [] } })
        return () => {}
      },
    }, 'main', cardId, { onDetail() { throw new Error('unexpected detail') }, onError(err) { mismatchError = err } })
    stopMismatch()
    assert.ok(mismatchError instanceof Error)

    mounted.unmount()
    controller.dispose()
  } finally {
    if (prevWindow === undefined) delete globalThis.window
    else globalThis.window = prevWindow
    if (prevDocument === undefined) delete globalThis.document
    else globalThis.document = prevDocument
  }
})

function snapshot(initial) {
  let current = initial
  const listeners = new Set()
  return {
    getSnapshot: () => current,
    set(next) { current = next; for (const listen of [...listeners]) listen() },
    subscribe(listen) { listeners.add(listen); return () => listeners.delete(listen) },
  }
}

function harness() {
  const mounted = snapshot('main')
  const files = { id: 'files', kind: 'files' }
  const old = { id: 'old-btw', kind: 'kabxx-btw' }
  const tabs = new Map([['main', [files, old]]])
  const inventory = () => [...tabs].flatMap(([sessionId, records]) => records.map(tab => ({
    sessionId, tabId: tab.id, kind: tab.kind, contentId: tab.kind,
  })))
  const openTabs = snapshot(inventory())
  const expanded = new Map()
  const activeTabs = new Map()
  const activePanes = new Map()
  const sidebarRight = {
    mounted, openTabs,
    tabsIn: id => tabs.get(id) ?? [],
    active: () => sidebarRight.tabsIn(mounted.getSnapshot()).find(tab => tab.id === activeTabs.get(mounted.getSnapshot())),
    isExpanded: () => expanded.get(mounted.getSnapshot()) ?? false,
    toggleExpanded: () => expanded.set(mounted.getSnapshot(), !sidebarRight.isExpanded()),
    openTabIn(id, kind, { paneId = activePanes.get(id) ?? 'left' } = {}) {
      expanded.set(id, true)
      activePanes.set(id, paneId)
      const existing = sidebarRight.tabsIn(id).find(tab => tab.kind === kind && (tab.paneId ?? 'left') === paneId)
      if (existing) {
        activeTabs.set(id, existing.id)
        return
      }
      const tabId = paneId === 'left' ? kind : `${kind}-${paneId}`
      activeTabs.set(id, tabId)
      tabs.set(id, [...sidebarRight.tabsIn(id), { id: tabId, kind, paneId }])
      openTabs.set(inventory())
    },
    moveIn(id, tabId, paneId) {
      tabs.set(id, sidebarRight.tabsIn(id).map(tab => tab.id === tabId ? { ...tab, paneId } : tab))
      openTabs.set(inventory())
    },
    closeIn(id, tabId) {
      tabs.set(id, sidebarRight.tabsIn(id).filter(tab => tab.id !== tabId))
      openTabs.set(inventory())
    },
  }
  const events = new Map()
  return {
    sidebarRight, mounted, files, remote: { btw: {} },
    on(event, listener) {
      const listeners = events.get(event) ?? new Set()
      events.set(event, listeners)
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    emit(event) { for (const listener of events.get(event) ?? []) listener() },
  }
}

test('usage follows the main chat cache buckets and keeps genuinely unknown usage absent', () => {
  const settled = usage => ({ status: 'completed', usage })
  assert.deepEqual(summarizeUsage([settled({ inputTokens: 100, outputTokens: 20 })]), {
    uncached: 100, cacheRead: 0, cacheWrite: 0, output: 20, total: 120, cacheRatio: 0,
  })
  assert.deepEqual(summarizeUsage([
    settled({ inputTokens: 100, outputTokens: 20 }),
    settled({ inputTokens: 80, cacheReadTokens: 50, cacheWriteTokens: 20, outputTokens: 10 }),
    { status: 'generating', usage: { inputTokens: 800, outputTokens: 2 } },
  ]), { uncached: 180, cacheRead: 50, cacheWrite: 20, output: 30, total: 280, cacheRatio: 0.2 })
  assert.deepEqual(summarizeUsage([settled(), settled({ totalTokens: 9 })]), {
    uncached: 0, cacheRead: 0, cacheWrite: 0, output: 0, total: 9, cacheRatio: null,
  })
  assert.equal(summarizeUsage([settled()]).total, 0)
})

test('usage prefers each reported total and falls back to available buckets', () => {
  const reported = { status: 'completed', usage: { inputTokens: 10, outputTokens: 5, totalTokens: 115 } }
  assert.deepEqual(summarizeUsage([reported]), {
    uncached: 10, cacheRead: 0, cacheWrite: 0, output: 5, total: 115, cacheRatio: 0,
  })
  assert.deepEqual(summarizeUsage([
    reported,
    { status: 'completed', usage: { inputTokens: 10, cacheReadTokens: 5, cacheWriteTokens: 5, outputTokens: 3 } },
    { status: 'completed', usage: { totalTokens: 2 } },
    { status: 'generating', usage: { totalTokens: 1_000 } },
  ]), { uncached: 20, cacheRead: 5, cacheWrite: 5, output: 8, total: 140, cacheRatio: 5 / 30 })
})

test('per-reply cache hit uses the exact prompt total and preserves missing cache buckets', () => {
  const reported = { inputTokens: 10, outputTokens: 5, totalTokens: 115 };
  assert.equal(turnCacheRatio({ ...reported, cacheReadTokens: 50 }), 50 / 110);
  assert.equal(turnCacheRatio({ ...reported, cacheWriteTokens: 50 }), null);
  assert.equal(turnCacheRatio({ ...reported, cacheReadTokens: 0 }), 0);

  const complete = { inputTokens: 10, outputTokens: 5, cacheReadTokens: 50, cacheWriteTokens: 50 };
  assert.equal(turnCacheRatio(complete), 50 / 110);
  assert.equal(turnCacheRatio({ ...complete, cacheWriteTokens: undefined }), null);
  assert.equal(turnCacheRatio({ ...reported, outputTokens: undefined, cacheReadTokens: 50 }), null);
  assert.equal(turnCacheRatio({ ...reported, totalTokens: 25, cacheReadTokens: 50 }), null);
  assert.equal(turnCacheRatio({ ...complete, totalTokens: 120 }), null);
  assert.equal(turnCacheRatio({ inputTokens: 0, outputTokens: 5, totalTokens: 5, cacheReadTokens: 0 }), null);
});

test('a late Safari composition confirmation cannot submit the draft', () => {
  let time = 100;
  const guard = createCompositionGuard(() => time);
  const enter = { key: 'Enter', nativeEvent: { isComposing: false } };
  guard.start();
  assert.ok(guard.active());
  assert.ok(guard.blocksSubmit(enter));
  guard.end();
  assert.equal(guard.active(), false);
  assert.ok(guard.blocksSubmit(enter));
  time += 9;
  assert.ok(guard.blocksSubmit(enter));
  time += 1;
  assert.ok(!guard.blocksSubmit(enter));
  assert.ok(guard.blocksSubmit({ ...enter, keyCode: 229 }));
  assert.ok(guard.blocksSubmit({ ...enter, nativeEvent: { isComposing: true } }));
})

test('follow-up Enter leaves application shortcuts and plain Shift+Enter to DSH', () => {
  const enter = { key: 'Enter' }
  for (const modifiers of [
    { altKey: true }, { ctrlKey: true, altKey: true }, { getModifierState: key => key === 'AltGraph' },
    { ctrlKey: true, metaKey: true }, { shiftKey: true, ctrlKey: true }, { shiftKey: true, metaKey: true },
    { shiftKey: true },
  ]) assert.equal(isFollowupSubmitKey({ ...enter, ...modifiers }), false)
  for (const modifiers of [{}, { ctrlKey: true }, { metaKey: true }]) {
    assert.equal(isFollowupSubmitKey({ ...enter, ...modifiers }), true)
  }
  assert.equal(isFollowupSubmitKey({ key: 'Escape' }), false)
})

test('sidebar formats token counts and clocks like the host and renders the estimated context separately', () => {
  assert.equal(formatTokenCount(81_000), '81K')
  assert.equal(formatTokenCount(12_230), '12.2K')
  assert.equal(formatTokenCount(1_240_000), '1.2M')
  const today = new Date(2026, 10, 20, 9, 0).getTime()
  assert.equal(formatMessageTime(today, 'zh-CN', today), '09:00')
  assert.equal(formatMessageTime(new Date(2026, 10, 19, 8, 5).getTime(), 'zh-CN', today), '11月19日 08:05')
  assert.equal(formatMessageTime(new Date(2025, 10, 19, 8, 5).getTime(), 'zh-CN', today), '2025年11月19日 08:05')
  assert.deepEqual(contextReading({ contextWindow: 200, estimatedTokens: 50 }), { used: 50, contextWindow: 200, percent: 25 })
  assert.equal(contextReading({ contextWindow: 200 }), null)
  assert.equal(contextReading({ contextWindow: null }), null)
})

test('history places the newest creation last without reordering the received rows', () => {
  const rows = [
    { id: 'late', createdAt: 3, updatedAt: 4 },
    { id: 'b', createdAt: 2, updatedAt: 4 },
    { id: 'a', createdAt: 2, updatedAt: 3 },
    { id: 'early', createdAt: 1, updatedAt: 20 },
  ]
  assert.deepEqual(orderHistory(rows).map(row => row.id), ['early', 'a', 'b', 'late'])
  assert.deepEqual(rows.map(row => row.id), ['late', 'b', 'a', 'early'])
})

function paneState(controller, sessionId = 'main', tabId) {
  const tabs = controller.getSnapshot().panes.get(sessionId)
  return (tabId === undefined ? tabs?.values().next().value : tabs?.get(tabId)) ?? null
}

const flush = () => new Promise(resolve => queueMicrotask(resolve))

// Exercise transitions against the native sidebar's per-session inventory shape.
test('switching sessions keeps each sidebar destination and respects explicit collapse and close', async () => {
  const ctx = harness()
  const { sidebarRight, mounted } = ctx
  const controller = makeController(ctx)
  try {
    await flush()
    assert.equal(controller.getSnapshot().performanceUsage, 'detailed')
    controller.setPerformanceUsage('compact')
    assert.equal(controller.getSnapshot().performanceUsage, 'compact')
    assert.deepEqual(sidebarRight.tabsIn('main'), [ctx.files])
    assert.equal(paneState(controller), null)

    assert.equal(controller.openDetail('main', 'thread'), true)
    const reveal = sidebarRight.openTabIn
    sidebarRight.openTabIn = () => assert.fail('in-pane navigation must not open or focus a native tab')
    controller.navigate('main', ctx.sidebarRight.active().id, null)
    assert.equal(paneState(controller).id, null)
    controller.navigate('main', ctx.sidebarRight.active().id, 'thread')
    assert.equal(paneState(controller).id, 'thread')
    sidebarRight.openTabIn = reveal
    mounted.set('other')
    assert.equal(paneState(controller, 'other'), null)
    assert.equal(controller.openList('main'), false)
    assert.equal(controller.openList('other'), true)
    mounted.set('main')
    await flush()
    assert.equal(sidebarRight.isExpanded(), true)
    assert.deepEqual(paneState(controller), { id: 'thread', restored: true })
    assert.equal(sidebarRight.tabsIn('main').length, 2)

    sidebarRight.toggleExpanded()
    mounted.set('other')
    assert.equal(paneState(controller, 'other').id, null)
    mounted.set('main')
    assert.equal(sidebarRight.isExpanded(), false)
    assert.equal(paneState(controller).id, 'thread')

    sidebarRight.closeIn('main', 'kabxx-btw')
    mounted.set('other')
    mounted.set('main')
    await flush()
    assert.equal(paneState(controller), null)
    assert.deepEqual(sidebarRight.tabsIn('main'), [ctx.files])
  } finally {
    controller.dispose()
  }
})

test('split sidebar tabs navigate independently and keep their destination when moved or revisited', async () => {
  const ctx = harness()
  const { sidebarRight, mounted } = ctx
  const controller = makeController(ctx)
  const state = tabId => paneState(controller, 'main', tabId)
  try {
    await flush()
    assert.equal(controller.openDetail('main', 'thread-a'), true)
    const left = sidebarRight.active().id
    const leftDetail = state(left)
    sidebarRight.openTabIn('main', 'kabxx-btw', { paneId: 'right' })
    const right = sidebarRight.active().id
    assert.notEqual(right, left)
    assert.equal(state(right).id, null)

    controller.navigate('main', right, 'thread-b')
    assert.equal(state(right).id, 'thread-b')
    assert.equal(state(left), leftDetail)
    controller.navigate('main', right, null)
    assert.equal(state(right).id, null)
    assert.equal(state(right).focusId, 'thread-b')
    assert.equal(state(left), leftDetail)
    assert.equal(controller.openDetail('main', 'thread-b'), true)
    assert.equal(state(right).id, 'thread-b')
    assert.equal(state(left), leftDetail)

    sidebarRight.moveIn('main', right, 'floating')
    assert.equal(state(right).id, 'thread-b')
    mounted.set('other')
    controller.navigate('main', right, 'stale-click')
    mounted.set('main')
    await flush()
    assert.deepEqual(state(left), { id: 'thread-a', restored: true })
    assert.deepEqual(state(right), { id: 'thread-b', restored: true })

    sidebarRight.closeIn('main', right)
    controller.navigate('main', right, 'stale-click')
    assert.equal(state(right), null)
    assert.equal(state(left).id, 'thread-a')
  } finally {
    controller.dispose()
  }
})

test('unsent drafts stay with their session and thread until that draft is accepted', async () => {
  const ctx = harness()
  const controller = makeController(ctx)
  const receipt = Promise.withResolvers()
  const accepted = { turnIndex: 1 }
  try {
    controller.openDetail('main', 'first')
    controller.setDraft('main', 'first', 'Draft A')
    controller.navigate('main', ctx.sidebarRight.active().id, null)
    controller.navigate('main', ctx.sidebarRight.active().id, 'second')
    assert.equal(controller.getDraft('main', 'second').text, '')
    controller.setDraft('main', 'second', 'Draft B')
    ctx.mounted.set('other')
    controller.setDraft('other', 'first', 'Draft C')
    ctx.mounted.set('main')
    controller.navigate('main', ctx.sidebarRight.active().id, 'first')
    assert.equal(controller.getDraft('main', 'first').text, 'Draft A')
    assert.equal(controller.getDraft('main', 'second').text, 'Draft B')
    assert.equal(controller.getDraft('other', 'first').text, 'Draft C')

    let sends = 0
    ctx.remote.btw.submitFollowup = (session, id, text) => {
      assert.deepEqual([session, id, text], ['main', 'first', 'Draft A'])
      sends += 1
      return receipt.promise
    }
    const pending = controller.submitDraft('main', 'first')
    assert.equal(controller.getDraft('main', 'first').saving, true)
    await controller.submitDraft('main', 'first')
    assert.equal(sends, 1)
    ctx.mounted.set('other')
    ctx.mounted.set('main')
    controller.setDraft('main', 'first', 'New input while sending')
    receipt.resolve({ ok: true, value: accepted })
    await pending
    assert.equal(controller.getDraft('main', 'first').text, 'New input while sending')
    assert.equal(controller.getDraft('main', 'first').receipt, accepted)
    assert.equal(controller.getDraft('main', 'first').saving, false)

    const rejection = Promise.withResolvers()
    ctx.remote.btw.submitFollowup = () => rejection.promise
    const rejected = controller.submitDraft('main', 'first')
    const checked = assert.rejects(rejected, /rejected/)
    ctx.mounted.set('other')
    rejection.resolve({ ok: false, error: { message: 'rejected' } })
    await checked
    ctx.mounted.set('main')
    assert.equal(controller.getDraft('main', 'first').text, 'New input while sending')
    assert.equal(controller.getDraft('main', 'first').error, 'sendFailed')
    assert.equal(controller.getDraft('main', 'second').error, undefined)
    ctx.remote.btw.submitFollowup = async () => ({ ok: true, value: { turnIndex: 2 } })
    await controller.submitDraft('main', 'first')
    assert.equal(controller.getDraft('main', 'first').text, '')
    assert.equal(controller.getDraft('main', 'first').error, undefined)
    assert.equal(controller.getDraft('main', 'second').text, 'Draft B')
  } finally {
    controller.dispose()
  }
  const reopened = makeController(ctx)
  try {
    assert.equal(reopened.getDraft('main', 'second').text, '')
  } finally {
    reopened.dispose()
  }
})

test('a lost follow-up receipt keeps the same submission ID until the question is accepted', async () => {
  const ctx = harness()
  const controller = makeController(ctx)
  const ids = []
  ctx.remote.btw.submitFollowup = async (_session, _thread, _question, id) => {
    ids.push(id)
    if (ids.length === 1) throw new Error('response lost')
    return { ok: true, value: { turnIndex: 1 } }
  }
  try {
    controller.setDraft('main', 'thread', 'continue')
    await assert.rejects(controller.submitDraft('main', 'thread'), /response lost/)
    ctx.mounted.set('other')
    ctx.mounted.set('main')
    await controller.submitDraft('main', 'thread')
    assert.match(ids[0], /^[a-f0-9]{32}$/u)
    assert.equal(ids[1], ids[0])
    assert.equal(controller.getDraft('main', 'thread').text, '')
    controller.setDraft('main', 'thread', 'continue')
    await controller.submitDraft('main', 'thread')
    assert.notEqual(ids[2], ids[0], 'a new intentional submission has its own ID')
  } finally {
    controller.dispose()
  }
})

test('a competing follow-up retains the draft and reports that the reply is generating', async () => {
  const ctx = harness()
  const controller = makeController(ctx)
  ctx.remote.btw.submitFollowup = async () => ({ ok: false, error: { code: 'btw/generating', message: 'Host rejection' } })
  try {
    controller.setDraft('main', 'thread', 'still unsent')
    await assert.rejects(controller.submitDraft('main', 'thread'), { code: 'btw/generating' })
    assert.equal(controller.getDraft('main', 'thread').text, 'still unsent')
    assert.equal(controller.getDraft('main', 'thread').error, 'stillGenerating')
    assert.equal(controller.getDraft('main', 'thread').saving, false)
    controller.clearGeneratingNotice('main', 'thread')
    assert.equal(controller.getDraft('main', 'thread').error, undefined)
    assert.equal(controller.getDraft('main', 'thread').text, 'still unsent')
  } finally {
    controller.dispose()
  }
})

test('a missing follow-up snapshot tells the user to start a new side question', async () => {
  const ctx = harness()
  const controller = makeController(ctx)
  ctx.remote.btw.submitFollowup = async () => ({ ok: false, error: {
    code: 'btw/snapshot-unavailable', message: 'Host rejection'
  } })
  try {
    controller.setDraft('main', 'thread', 'still unsent')
    await assert.rejects(controller.submitDraft('main', 'thread'), { code: 'btw/snapshot-unavailable' })
    const draft = controller.getDraft('main', 'thread')
    assert.equal(zh.ui[draft.error], '侧问上下文已失效，请发起新的侧问。')
    assert.equal(en.ui[draft.error], 'The context for this side question is unavailable. Start a new side question.')
    assert.equal(draft.text, 'still unsent')
    assert.equal(draft.saving, false)
  } finally {
    controller.dispose()
  }
})

test('each active first-question submission has its own ID even with identical text', async () => {
  const ctx = harness()
  const controller = makeController(ctx)
  const attempts = []
  ctx.remote.btw.submitCreate = (sessionId, question, id) => {
    assert.equal(sessionId, 'main')
    assert.equal(question, 'same question')
    const receipt = Promise.withResolvers()
    attempts.push({ id, receipt })
    return receipt.promise
  }
  const source = makeSource(controller, key => zh.ui[key])
  const { claim } = await source.matchEnter({ sessionId: 'main' }, '/侧问 same question',
    new AbortController().signal, { attachments: 0 })
  try {
    const submissions = [claim.submit('same question'), claim.submit('same question'), claim.submit('same question')]
    assert.equal(new Set(attempts.map(attempt => attempt.id)).size, 3)
    for (const attempt of attempts) assert.match(attempt.id, /^[a-f0-9]{32}$/u)
    for (const { id, receipt } of attempts.toReversed()) receipt.resolve({ ok: true, value: { id } })
    assert.deepEqual(await Promise.all(submissions), Array(3).fill({ kind: 'success' }))
    assert.equal(controller.getSnapshot().cards.main.id, attempts[2].id)
    assert.equal(controller.getSnapshot().listRevision, 3)
  } finally {
    controller.dispose()
  }
})

test('resending a rejected first question advances card ordering with a new ID', async () => {
  const ctx = harness()
  const controller = makeController(ctx)
  const attempts = []
  ctx.remote.btw.submitCreate = async (_sessionId, question, id) => {
    attempts.push(id)
    if (attempts.length === 1) return { ok: false, error: { code: 'btw/save-failed', message: 'Host rejection' } }
    return { ok: true, value: { id: question } }
  }
  try {
    await assert.rejects(controller.createCard('main', 'first'), { code: 'btw/save-failed' })
    await controller.createCard('main', 'second')
    await controller.createCard('main', 'first')
    assert.equal(new Set(attempts).size, 3)
    assert.equal(controller.getSnapshot().cards.main.id, 'first')
  } finally {
    controller.dispose()
  }
})

test('exact command interception, text-only envelope and independent submit', async () => {
  const ctx = harness()
  const call = []
  ctx.remote.btw.submitCreate = async (id, question) => {
    call.push([id, question])
    return { ok: true, value: { id: 'created' } }
  }
  const controller = makeController(ctx)
  const icon = () => null
  const source = makeSource(controller, key => zh.ui[key] ?? key, icon)
  const signal = new AbortController().signal
  const session = { sessionId: 'main' }
  const menu = query => source.candidates(session, { query, position: 'leading' })
  const [candidate] = await menu('')
  assert.deepEqual(candidate, { name: 'btw', label: '侧问', description: '发起侧问，或查看当前会话的侧问记录', icon })
  assert.deepEqual(await menu('bt'), [candidate])
  assert.deepEqual(await menu('侧'), [candidate])
  assert.deepEqual(await menu('goal'), [])
  const picked = source.onPick({ session, position: 'leading', candidate })
  assert.equal(picked.claim.token, '/侧问 ')
  assert.equal((await picked.claim.submit('')).kind, 'success')
  assert.equal((await source.matchClaim(session, '/侧问', signal)).token, '/侧问 ')
  assert.equal((await source.matchClaim(session, '/btw', signal)).token, '/btw ')
  const spaceEn = source.matchSpace(session, '/btw')
  assert.equal(spaceEn instanceof Promise, false)
  assert.equal(spaceEn.claim.token, '/btw ')
  assert.equal(spaceEn.claim.hint, zh.ui.commandHint)
  assert.equal(spaceEn.claim.attachments, false)
  const spaceZh = source.matchSpace(session, '/侧问')
  assert.equal(spaceZh.claim.token, '/侧问 ')
  assert.equal(source.matchSpace(session, '/BTW'), undefined)
  assert.equal(source.matchSpace(session, '/btw-other'), undefined)
  assert.equal(source.matchSpace(session, '/goal'), undefined)
  assert.equal(source.matchSpace(session, 'btw'), undefined)
  const english = makeSource(controller, key => key === 'commandSpelling' ? 'btw' : key, icon)
  assert.equal(english.onPick({ session, position: 'leading', candidate }).claim.token, '/btw ')
  const match = (value, attachments = 0) => source.matchEnter(session, value, signal, { attachments })
  assert.equal(await match('/btw-other x'), undefined)
  assert.equal(await match('/侧问其他 x'), undefined)
  assert.equal(await match('/goal x'), undefined)
  assert.equal(await match('/BTW x'), undefined)
  await assert.rejects(match('/btw hi', 1), { message: zh.ui.textOnly })
  await assert.rejects(match('/侧问 hi', 1), { message: zh.ui.textOnly })
  assert.equal((await match('/btw')).claim.token, '/btw ')
  assert.equal((await match('/侧问')).claim.token, '/侧问 ')
  assert.equal((await (await match('/btw')).claim.submit('')).kind, 'success')
  assert.equal((await (await match('/侧问')).claim.submit('')).kind, 'success')
  assert.equal(paneState(controller).id, null)
  assert.equal((await (await match('/btw  继续讨论')).claim.submit('  继续讨论 ')).kind, 'success')
  assert.equal((await (await match('/侧问  再问一句')).claim.submit('  再问一句 ')).kind, 'success')
  assert.equal((await spaceEn.claim.submit('空格触发')).kind, 'success')
  assert.deepEqual(call, [['main', '继续讨论'], ['main', '再问一句'], ['main', '空格触发']])
  assert.equal(controller.getSnapshot().cards.main.id, 'created')
  controller.dismiss('main', 'created')
  assert.deepEqual(controller.getSnapshot().cards, {})
  controller.dispose()
})

test('embedded sidebar sessions and subagent sessions cannot trigger or leak BTW requests', async () => {
  const ctx = harness()
  const subagents = new Set(['sub-main', 'sub-aside'])
  ctx.sessions = {
    subagentAddress: id => subagents.has(id) ? { parentSessionId: 'main', childSessionId: id, mode: 'continuable' } : undefined,
  }
  const calls = []
  let getCalls = 0
  ctx.remote.btw.submitCreate = async (id, question) => {
    calls.push([id, question])
    return { ok: true, value: { id: 'created', sessionId: id } }
  }
  ctx.remote.btw.get = async () => {
    getCalls += 1
    return { ok: true, value: { id: 'remembered', sessionId: 'sub-aside' } }
  }
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, 'localStorage')
  const storage = new Map([['dsh.btw.card.sub-aside', 'remembered'], ['dsh.btw.card.sub-main', 'remembered']])
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: {
    getItem: key => storage.get(key) ?? null,
    setItem: (key, value) => storage.set(key, value),
    removeItem: key => storage.delete(key),
  } })
  const controller = makeController(ctx)
  const source = makeSource(controller, key => zh.ui[key] ?? key)
  const signal = new AbortController().signal
  try {
    // Case A: embedded sidebar conversation (child !== mounted parent).
    const aside = { sessionId: 'sub-aside' }
    assert.deepEqual(await source.candidates(aside, { query: '', position: 'leading' }), [])
    assert.equal(source.onPick({ session: aside, position: 'leading', candidate: { name: 'btw' } }), undefined)
    assert.equal(source.matchSpace(aside, '/btw'), undefined)
    assert.equal(source.matchSpace(aside, '/侧问'), undefined)
    assert.equal(await source.matchClaim(aside, '/btw', signal), undefined)
    assert.equal(await source.matchEnter(aside, '/btw question', signal, { attachments: 0 }), undefined)
    assert.equal(await source.matchEnter(aside, '/btw question', signal, { attachments: 1 }), undefined)
    await assert.rejects(controller.createCard('sub-aside', 'question'), { code: 'btw/session-unavailable' })
    await controller.restoreCard('sub-aside')
    assert.equal(controller.openList('sub-aside'), false)

    // Non-subagent session that is not the mounted main session is also rejected.
    const unmounted = { sessionId: 'other-main' }
    assert.deepEqual(await source.candidates(unmounted, { query: 'btw', position: 'leading' }), [])
    assert.equal(source.matchSpace(unmounted, '/btw'), undefined)
    assert.equal(await source.matchEnter(unmounted, '/btw question', signal, { attachments: 0 }), undefined)

    // Case B: subagent opened in the main column (mounted === subagent, subagentAddress !== undefined).
    ctx.mounted.set('sub-main')
    const mainSub = { sessionId: 'sub-main' }
    assert.deepEqual(await source.candidates(mainSub, { query: '', position: 'leading' }), [])
    assert.equal(source.onPick({ session: mainSub, position: 'leading', candidate: { name: 'btw' } }), undefined)
    assert.equal(source.matchSpace(mainSub, '/btw'), undefined)
    assert.equal(await source.matchClaim(mainSub, '/btw', signal), undefined)
    assert.equal(await source.matchEnter(mainSub, '/btw question', signal, { attachments: 0 }), undefined)
    await assert.rejects(controller.createCard('sub-main', 'question'), { code: 'btw/session-unavailable' })
    await controller.restoreCard('sub-main')
    assert.equal(controller.openList('sub-main'), false)

    // A claim created while on a supported session must not fire submitCreate once that session is no longer mounted.
    ctx.mounted.set('main')
    const { claim } = source.matchSpace({ sessionId: 'main' }, '/btw')
    ctx.mounted.set(undefined)
    assert.deepEqual(await claim.submit('stale question'), { kind: 'error', text: zh.ui.sidebarUnavailable })

    assert.deepEqual(calls, [])
    assert.equal(getCalls, 0)
    assert.equal(storage.get('dsh.btw.card.sub-aside'), 'remembered')
  } finally {
    controller.dispose()
    if (descriptor) Object.defineProperty(globalThis, 'localStorage', descriptor)
    else delete globalThis.localStorage
  }
})

test('dispose closes BTW tabs across all adopted sessions even when sidebarRight.mounted is undefined', async () => {
  const ctx = harness()
  const { sidebarRight, mounted } = ctx
  sidebarRight.openTabIn('other', 'files')
  const controller = makeController(ctx)
  try {
    await flush()
    assert.equal(controller.openDetail('main', 'thread-1'), true)
    mounted.set('other')
    assert.equal(controller.openList('other'), true)
    assert.ok(sidebarRight.tabsIn('main').some(tab => tab.kind === 'kabxx-btw'))
    assert.ok(sidebarRight.tabsIn('other').some(tab => tab.kind === 'kabxx-btw'))

    // Simulate navigating to the Plugins panel where sidebarRight.mounted becomes undefined.
    mounted.set(undefined)
    assert.equal(controller.getSnapshot().sessionId, undefined)
  } finally {
    controller.dispose()
  }
  assert.equal(sidebarRight.tabsIn('main').some(tab => tab.kind === 'kabxx-btw'), false)
  assert.equal(sidebarRight.tabsIn('other').some(tab => tab.kind === 'kabxx-btw'), false)
  assert.deepEqual(sidebarRight.tabsIn('main'), [ctx.files])
  assert.equal(sidebarRight.tabsIn('other').some(tab => tab.kind === 'files'), true)
})

test('an unsaved session uses the localized native command error while leaving list access available', async () => {
  const ctx = harness()
  const session = { sessionId: 'main' }
  const signal = new AbortController().signal
  const controller = makeController(ctx)
  const rejected = { ok: false, error: { code: 'btw/session-not-saved', message: 'Host fallback' } }
  const draft = '我的草稿'
  try {
    for (const locale of [zh.ui, en.ui]) {
      const source = makeSource(controller, key => locale[key])
      const match = line => source.matchEnter(session, line, signal, { attachments: 0 })
      ctx.remote.btw.submitCreate = async (id, question) => {
        assert.equal(id, session.sessionId)
        assert.equal(question, draft)
        return rejected
      }
      const { claim } = await match(`/侧问 ${draft}`)
      assert.deepEqual(await claim.submit(draft), { kind: 'error', text: locale.sessionNotSaved })
      assert.deepEqual(controller.getSnapshot().cards, {})
      const list = await match('/btw')
      assert.deepEqual(await list.claim.submit(''), { kind: 'success' })
      assert.equal(paneState(controller).id, null)
      for (const [code, text] of [
        ['btw/model-unavailable', locale.modelUnavailable],
        ['btw/save-failed', locale.saveFailed],
      ]) {
        ctx.remote.btw.submitCreate = async () => ({ ok: false, error: { code, message: 'Host fallback' } })
        assert.deepEqual(await claim.submit(draft), { kind: 'error', text })
      }
      ctx.remote.btw.submitCreate = async () => ({ ok: false, error: { code: 'btw/unexpected', message: 'Host fallback' } })
      await assert.rejects(claim.submit(draft), { code: 'btw/unexpected', message: 'Host fallback' })
    }
  } finally {
    controller.dispose()
  }
})

test('explicitly reopening history resets its position but adding a card only refreshes the contents', async () => {
  const ctx = harness()
  ctx.remote.btw.submitCreate = async () => ({ ok: true, value: { id: 'new' } })
  const controller = makeController(ctx)
  try {
    assert.equal(controller.openList('main'), true)
    const first = controller.getSnapshot()
    const firstPane = paneState(controller)
    await controller.createCard('main', 'question')
    assert.equal(paneState(controller).listOpenedAt, firstPane.listOpenedAt)
    assert.ok(controller.getSnapshot().listRevision > first.listRevision)
    assert.equal(controller.openList('main'), true)
    assert.ok(paneState(controller).listOpenedAt > firstPane.listOpenedAt)
  } finally {
    controller.dispose()
  }
})

test('a card stays until dismissed or replaced by a newer accepted side question', async () => {
  const ctx = harness()
  const controller = makeController(ctx)
  const accepted = id => ({ ok: true, value: { id } })
  try {
    ctx.remote.btw.submitCreate = async () => accepted('first')
    await controller.createCard('main', 'first')
    controller.openList('main')
    controller.openDetail('main', 'first')
    assert.equal(controller.getSnapshot().cards.main.id, 'first')

    const next = Promise.withResolvers()
    ctx.remote.btw.submitCreate = () => next.promise
    const pending = controller.createCard('main', 'next')
    ctx.remote.btw.submitCreate = async () => ({ ok: false, error: { message: 'rejected' } })
    await assert.rejects(controller.createCard('main', 'rejected'), /rejected/)
    assert.equal(controller.getSnapshot().cards.main.id, 'first')
    next.resolve(accepted('next'))
    await pending
    assert.equal(controller.getSnapshot().cards.main.id, 'next')

    const older = Promise.withResolvers()
    ctx.remote.btw.submitCreate = () => older.promise
    const late = controller.createCard('main', 'older')
    ctx.remote.btw.submitCreate = async () => accepted('newest')
    await controller.createCard('main', 'newest')
    assert.equal(controller.getSnapshot().cards.main.id, 'newest')
    controller.dismiss('main', 'newest')
    older.resolve(accepted('older'))
    await late
    assert.deepEqual(controller.getSnapshot().cards, {})
  } finally {
    controller.dispose()
  }
})

test('moving a card to the sidebar only dismisses it once the side question is visible', async () => {
  const ctx = harness()
  const { sidebarRight } = ctx
  const controller = makeController(ctx)
  const create = id => ({ ok: true, value: { id, sessionId: 'main', turns: [{ status: 'generating' }] } })
  try {
    await flush()
    ctx.remote.btw.submitCreate = async () => create('first')
    await controller.createCard('main', 'first')
    assert.equal(controller.openList('main'), true)
    sidebarRight.toggleExpanded()

    const open = sidebarRight.openTabIn
    sidebarRight.openTabIn = () => {}
    assert.equal(controller.moveCardToSidebar('main', 'first'), false)
    assert.equal(controller.getSnapshot().cards.main.id, 'first')
    assert.equal(paneState(controller).id, null)

    sidebarRight.openTabIn = open
    assert.equal(controller.moveCardToSidebar('main', 'stale'), false)
    assert.equal(controller.getSnapshot().cards.main.id, 'first')
    assert.equal(controller.moveCardToSidebar('main', 'first'), true)
    assert.equal(sidebarRight.isExpanded(), true)
    assert.deepEqual(paneState(controller), { id: 'first' })
    assert.deepEqual(controller.getSnapshot().cards, {})
    assert.equal(controller.moveCardToSidebar('main', 'first'), false)
  } finally {
    controller.dispose()
  }
})

test('a card restores on return and page reopen until dismissed or moved to the sidebar', async () => {
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, 'localStorage')
  const preferences = new Map()
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: {
    getItem: key => preferences.get(key) ?? null,
    setItem: (key, value) => preferences.set(key, value),
    removeItem: key => preferences.delete(key),
  } })
  const ctx = harness()
  const crashed = { id: 'finished', sessionId: 'main', turns: [{ reply: 'saved reply' }] }
  const controllers = []
  const start = () => {
    const controller = makeController(ctx)
    controllers.push(controller)
    return controller
  }
  ctx.remote.btw.submitCreate = async () => ({ ok: true, value: { ...crashed, turns: [] } })
  ctx.remote.btw.get = async (sessionId, id) => {
    assert.equal(sessionId, 'main')
    assert.equal(id, 'finished')
    return { ok: true, value: crashed }
  }
  try {
    const first = start()
    await flush()
    await first.createCard('main', 'question')
    first.openDetail('main', 'finished')
    ctx.mounted.set('other')
    await first.restoreCard('other')
    assert.deepEqual(first.getSnapshot().cards, {})
    ctx.mounted.set('main')
    await first.restoreCard('main')
    assert.deepEqual(first.getSnapshot().cards.main, crashed)
    assert.equal(paneState(first).id, 'finished')
    first.dispose()

    // The native layout can still contain a disk-restored tab on a page load.
    ctx.sidebarRight.openTabIn('main', 'kabxx-btw')
    const reopened = start()
    await flush()
    await reopened.restoreCard('main')
    assert.deepEqual(ctx.sidebarRight.tabsIn('main'), [ctx.files])
    assert.equal(paneState(reopened), null)
    assert.deepEqual(reopened.getSnapshot().cards.main, crashed)
    assert.equal(reopened.moveCardToSidebar('main', 'finished'), true)
    ctx.sidebarRight.closeIn('main', 'kabxx-btw')
    await reopened.restoreCard('main')
    assert.deepEqual(reopened.getSnapshot().cards, {})
    reopened.dispose()

    const afterMove = start()
    await afterMove.restoreCard('main')
    assert.deepEqual(afterMove.getSnapshot().cards, {})
  } finally {
    for (const controller of controllers) controller.dispose()
    if (descriptor) Object.defineProperty(globalThis, 'localStorage', descriptor)
    else delete globalThis.localStorage
  }
})

test('a remembered card restores on reconnect whether the first read already failed or is still pending', async () => {
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, 'localStorage')
  const detail = { id: 'remembered', sessionId: 'main' }
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: {
    getItem: key => key === 'dsh.btw.card.main' ? detail.id : null,
  } })
  try {
    for (const reconnectBeforeFailure of [false, true]) {
      const ctx = harness()
      const interrupted = Promise.withResolvers()
      let reads = 0
      ctx.remote.btw.get = (sessionId, id) => {
        assert.equal(sessionId, 'main')
        assert.equal(id, detail.id)
        reads += 1
        return reads === 1 ? interrupted.promise : Promise.resolve({ ok: true, value: detail })
      }
      const controller = makeController(ctx)
      try {
        const firstRestore = controller.restoreCard('main')
        assert.equal(controller.restoreCard('main'), firstRestore)
        await flush()
        assert.equal(reads, 1)
        if (reconnectBeforeFailure) ctx.emit('connection/reset')
        interrupted.reject(new Error('connection lost'))
        await firstRestore
        if (!reconnectBeforeFailure) {
          assert.deepEqual(controller.getSnapshot().cards, {})
          assert.equal(reads, 1)
          ctx.emit('connection/reset')
        }
        // Two simultaneous notifications may share the same restore read.
        ctx.emit('connection/reset')
        await flush()
        await flush()
        assert.equal(controller.getSnapshot().cards.main, detail)
        assert.equal(reads, 2)
        assert.equal(paneState(controller), null)
        controller.dismiss('main', detail.id)
        ctx.emit('connection/reset')
        await flush()
        assert.equal(reads, 2)
        assert.deepEqual(controller.getSnapshot().cards, {})
      } finally {
        controller.dispose()
      }
      ctx.emit('connection/reset')
      await flush()
      assert.equal(reads, 2)
    }
  } finally {
    if (descriptor) Object.defineProperty(globalThis, 'localStorage', descriptor)
    else delete globalThis.localStorage
  }
})

test('a reconnect read cannot restore a stale card after a session switch or a replacement', async () => {
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, 'localStorage')
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: {
    getItem: key => key === 'dsh.btw.card.main' ? 'older' : null,
  } })
  try {
    for (const replace of [false, true]) {
      const ctx = harness()
      const found = Promise.withResolvers()
      ctx.remote.btw.get = () => found.promise
      const newer = { sessionId: 'main', id: 'newer' }
      ctx.remote.btw.submitCreate = async () => ({ ok: true, value: newer })
      const controller = makeController(ctx)
      try {
        ctx.emit('connection/reset')
        const pending = controller.restoreCard('main')
        await flush()
        if (replace) {
          await controller.createCard('main', 'new question')
          controller.dismiss('main', newer.id)
        } else {
          ctx.mounted.set('other')
          ctx.mounted.set('main')
        }
        found.resolve({ ok: true, value: { sessionId: 'main', id: 'older' } })
        await pending
        assert.deepEqual(controller.getSnapshot().cards, {})
      } finally {
        controller.dispose()
      }
    }
  } finally {
    if (descriptor) Object.defineProperty(globalThis, 'localStorage', descriptor)
    else delete globalThis.localStorage
  }
})

test('dismissing an older card in another tab preserves the newer card on reload', async () => {
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, 'localStorage')
  const preferences = new Map()
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: {
    getItem: key => preferences.get(key) ?? null,
    setItem: (key, value) => preferences.set(key, value),
    removeItem: key => preferences.delete(key),
  } })
  const controllers = []
  const start = () => {
    const ctx = harness()
    ctx.remote.btw.submitCreate = async (sessionId, id) => ({ ok: true, value: { sessionId, id } })
    ctx.remote.btw.get = ctx.remote.btw.submitCreate
    const controller = makeController(ctx)
    controllers.push(controller)
    return controller
  }
  try {
    for (const closeOlder of [
      controller => controller.dismiss('main', 'older'),
      controller => assert.equal(controller.moveCardToSidebar('main', 'older'), true),
    ]) {
      preferences.clear()
      const oldTab = start()
      await oldTab.createCard('main', 'older')
      await start().createCard('main', 'newer')
      closeOlder(oldTab)
      assert.deepEqual(oldTab.getSnapshot().cards, {})
      const reloaded = start()
      await reloaded.restoreCard('main')
      assert.equal(reloaded.getSnapshot().cards.main.id, 'newer')
      reloaded.dismiss('main', 'older')
      assert.equal(reloaded.getSnapshot().cards.main.id, 'newer')
      reloaded.dismiss('main', 'newer')
      assert.equal(preferences.size, 0)
    }
  } finally {
    for (const controller of controllers) controller.dispose()
    if (descriptor) Object.defineProperty(globalThis, 'localStorage', descriptor)
    else delete globalThis.localStorage
  }
})

test('a late create receipt is remembered only for its own session', async () => {
  const ctx = harness()
  const receipt = Promise.withResolvers()
  ctx.remote.btw.submitCreate = () => receipt.promise
  const detail = { id: 'accepted', sessionId: 'main' }
  ctx.remote.btw.get = async () => ({ ok: true, value: detail })
  const controller = makeController(ctx)
  try {
    const pending = controller.createCard('main', 'question')
    ctx.mounted.set('other')
    receipt.resolve({ ok: true, value: detail })
    await pending
    assert.deepEqual(controller.getSnapshot().cards, {})
    ctx.mounted.set('main')
    await controller.restoreCard('main')
    assert.equal(controller.getSnapshot().cards.main, detail)
  } finally {
    controller.dispose()
  }
})

test('dictation takes duration, byte budget and selection from the DSH catalog per recording', async () => {
  const ctx = harness()
  const requests = []
  ctx.remote.speech = {
    async transcribe(request, signal) {
      requests.push({ request, signal })
      return { ok: true, value: { text: 'draft' } }
    },
  }
  const controller = makeController(ctx)
  try {
    const catalog = (providerId, maxDurationSeconds, maxAudioBytes) => ({
      selection: { providerId }, maxDurationSeconds, maxAudioBytes,
      providers: [{ id: providerId, preparation: { phase: 'ready' } }],
    })
    assert.equal(controller.beginDictation(), undefined)
    controller.setSpeechCatalog({ ...catalog('first', 73, 4), providers: [{ id: 'first', preparation: { phase: 'unprepared' } }] }, ctx.remote.speech)
    assert.equal(controller.getSnapshot().speechMounted, true)
    assert.equal(controller.getSnapshot().dictationAvailable, false)
    assert.equal(controller.beginDictation(), undefined)
    controller.setSpeechCatalog(catalog('first', 73, 4), ctx.remote.speech)
    const first = controller.beginDictation()
    controller.setSpeechCatalog(catalog('second', 14, 9), ctx.remote.speech)
    const second = controller.beginDictation()
    assert.equal(first.maxDurationSeconds, 73)
    assert.equal(second.maxDurationSeconds, 14)
    const signal = new AbortController().signal
    await assert.rejects(first.transcribe(new Blob(['abcde']), signal), /too large/)
    assert.equal(await first.transcribe(new Blob(['abcd']), signal), 'draft')
    assert.equal(await second.transcribe(new Blob(['abcde']), signal), 'draft')
    assert.deepEqual(requests, [
      { request: { audioBase64: 'YWJjZA==', providerId: 'first' }, signal },
      { request: { audioBase64: 'YWJjZGU=', providerId: 'second' }, signal },
    ])
    controller.setSpeechCatalog(undefined)
    assert.equal(controller.getSnapshot().speechMounted, false)
    assert.equal(controller.beginDictation(), undefined)
  } finally {
    controller.dispose()
  }
})

test('speech readiness follows native reconnects and reopens an ended readiness stream', { timeout: 8000 }, async () => {
  const fromDsh = createRequire(resolve(process.env.DSH_INSTALL_DIR, 'package.json'))
  const { RemoteStream, RemoteStreamCarrierError } = await import(pathToFileURL(fromDsh.resolve('@deepseek-ai/dsh-api-gateway/client')).href)
  const ctx = harness()
  const controller = makeController(ctx)
  const generation = snapshot({})
  const disconnected = Promise.withResolvers()
  const hostClosed = Promise.withResolvers()
  const ready = (providerId, maxDurationSeconds) => ({
    selection: { providerId }, maxDurationSeconds, maxAudioBytes: 10,
    providers: [{ id: providerId, preparation: { phase: 'ready' } }],
  })
  const signals = []
  const transcriptions = []
  const speech = {
    async transcribe(request) {
      transcriptions.push(request)
      return { ok: true, value: { text: 'recorded during reconnection' } }
    },
    async *follow(signal) {
      signals.push(signal)
      if (signals.length === 1) {
        yield ready('before', 31)
        await disconnected.promise
        throw new RemoteStreamCarrierError('The test connection dropped')
      }
      if (signals.length === 2) {
        yield ready('after', 73)
        await hostClosed.promise
        return
      }
      yield ready('reopened', 89)
      if (!signal.aborted) await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }))
    },
  }
  const waitFor = predicate => new Promise(resolve => {
    if (predicate()) { resolve(); return }
    const stop = controller.subscribe(() => {
      if (predicate()) { stop(); resolve() }
    })
  })
  const stop = observeSpeech({ speech, $stream: options => new RemoteStream({ generation }, options) }, controller)
  try {
    await waitFor(() => controller.beginDictation()?.maxDurationSeconds === 31)
    const activeRecording = controller.beginDictation()
    generation.set(undefined)
    const fellOffline = waitFor(() => !controller.getSnapshot().dictationAvailable)
    disconnected.resolve()
    await fellOffline
    assert.equal(controller.getSnapshot().speechMounted, true)
    assert.equal(controller.beginDictation(), undefined)
    assert.equal(signals.length, 1)
    const recovered = waitFor(() => controller.beginDictation()?.maxDurationSeconds === 73)
    generation.set({})
    await recovered
    assert.equal(signals.length, 2)
    assert.equal(await activeRecording.transcribe(new Blob(['audio']), new AbortController().signal), 'recorded during reconnection')
    assert.deepEqual(transcriptions, [{ providerId: 'before', audioBase64: 'YXVkaW8=' }])
    const reopened = waitFor(() => controller.beginDictation()?.maxDurationSeconds === 89)
    hostClosed.resolve()
    await reopened
    assert.equal(signals.length, 3)
  } finally {
    disconnected.resolve()
    hostClosed.resolve()
    await stop()
    controller.dispose()
  }
  assert.ok(signals.every(signal => signal.aborted))
  assert.equal(controller.getSnapshot().speechMounted, false)
})

test('a sidebar thread reopens with current history after a native carrier loss', { timeout: 8000 }, async () => {
  const fromDsh = createRequire(resolve(process.env.DSH_INSTALL_DIR, 'package.json'))
  const { RemoteStream, RemoteStreamCarrierError } = await import(pathToFileURL(fromDsh.resolve('@deepseek-ai/dsh-api-gateway/client')).href)
  const ctx = harness()
  const generation = snapshot({})
  const disconnect = Promise.withResolvers()
  const first = Promise.withResolvers()
  const offline = Promise.withResolvers()
  const second = Promise.withResolvers()
  const signals = []
  ctx.remote.$stream = options => new RemoteStream({ generation }, options)
  ctx.remote.btw.watchThread = async function* (_session, _id, signal) {
    signals.push(signal)
    yield { kind: 'snapshot', detail: { version: signals.length } }
    if (signals.length === 1) {
      await disconnect.promise
      throw new RemoteStreamCarrierError('The test connection dropped')
    }
    if (!signal.aborted) await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }))
  }
  const controller = makeController(ctx)
  const stop = controller.watchThread('main', 'thread', event => {
    if (event.detail.version === 1) first.resolve(event)
    else second.resolve(event)
  }, offline.resolve)
  try {
    assert.equal((await first.promise).kind, 'snapshot')
    generation.set(undefined)
    disconnect.resolve()
    assert.match((await offline.promise).message, /connection dropped/)
    assert.equal(signals.length, 1)
    generation.set({})
    assert.equal((await second.promise).detail.version, 2)
  } finally {
    disconnect.resolve()
    stop()
    controller.dispose()
  }
  assert.ok(signals.every(signal => signal.aborted))
})

test('dropping a UI subscription aborts only its own Remote stream', async () => {
  const ctx = harness()
  const signals = []
  ctx.remote.btw.watch = function (session, thread, version, signal) {
    assert.equal(session, 'main')
    assert.equal(version, null)
    signals.push(signal)
    return (async function* () {
      yield { id: thread }
      if (!signal.aborted) await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }))
    })()
  }
  const controller = makeController(ctx)
  const first = Promise.withResolvers()
  const second = Promise.withResolvers()
  const stop = controller.watch('main', 'thread', first.resolve)
  controller.watch('main', 'thread', second.resolve)
  assert.equal((await first.promise).id, 'thread')
  await second.promise
  stop()
  assert.equal(signals[0].aborted, true)
  assert.equal(signals[1].aborted, false)
  controller.dispose()
  assert.equal(signals[1].aborted, true)
})

test('the side pane applies admitted turns and reply increments without rebuilding old turns', () => {
  const old = { question: 'old', reply: 'keep me', status: 'completed' }
  const initial = { id: 'thread', sessionId: 'main', version: 3, turns: [old] }
  const change = (version, firstTurn, turns, reply) => ({ kind: 'change', version, updatedAt: version, firstTurn, turns, reply })
  const admitted = { question: 'new', reply: '', status: 'generating' }
  const pending = applyThreadEvent(initial, change(4, 1, [admitted]))
  assert.equal(applyThreadEvent(pending, change(4, 1, [admitted])), pending)
  const prefix = applyThreadEvent(pending, change(6, 2, [], { offset: 0, text: 'first', status: 'generating' }))
  const third = { question: 'third', reply: '', status: 'generating' }
  const answer = applyThreadEvent(prefix, change(9, 2, [third], {
    offset: 5, text: ' second', status: 'completed', finishedAt: 123, usage: { outputTokens: 7 },
  }))
  assert.equal(answer.turns[0], old)
  assert.equal(answer.turns[1].reply, 'first second')
  assert.equal(answer.turns[1].finishedAt, 123)
  assert.deepEqual(answer.turns[1].usage, { outputTokens: 7 })
  assert.equal(answer.turns[2], third)
  assert.equal(applyThreadEvent(answer, change(6, 2, [])), answer)
  assert.throws(() => applyThreadEvent(answer, change(10, 2, [])), /turn position/)
  assert.throws(() => applyThreadEvent(prefix, change(10, 2, [], {
    offset: 6, text: 'missed text', status: 'generating',
  })), /reply offset/)
})

test('wire keeps generation success separate from a failed archive write', () => {
  const sessionId = 'session-'.repeat(40)
  const detail = { id: 'thread', sessionId, version: 1, turns: [{ question: 'new', reply: 'answer', status: 'generating', createdAt: 1 }] }
  const updated = applyReply(detail, 0, { version: 2, updatedAt: 2, offset: 6, text: '', status: 'completed', finishedAt: 2, saveError: 'write-failure' })
  assert.equal(parseSessionId(sessionId), sessionId)
  assert.deepEqual(parseTurn(updated.turns[0]), {
    question: 'new', reply: 'answer', status: 'completed', createdAt: 1, finishedAt: 2, saveError: 'write-failure',
  })
  const longError = 'error '.repeat(100)
  assert.equal(parseTurn({ ...updated.turns[0], status: 'failed', error: longError }).error, longError)
})

test('installed Cordis and Gateway let the real plugin caller resolve remote.btw', { timeout: 8000 }, async () => {
  const fromDsh = name => import(pathToFileURL(createRequire(resolve(process.env.DSH_INSTALL_DIR, 'package.json')).resolve(name)).href)
  const [{ Context, Service }, { TypertRegistry }, gateway] = await Promise.all([
    fromDsh('@deepseek-ai/cordis'), fromDsh('@deepseek-ai/dsh-typert-registry'), fromDsh('@deepseek-ai/dsh-api-gateway/client'),
  ])
  class StrictSessions extends Service {
    constructor(scope) { super(scope, 'sessions') }
    subagentAddress(id) {
      return id === 'subagent' ? { parentSessionId: 'main', childSessionId: id, mode: 'continuable' } : undefined
    }
  }
  const ctx = new Context()
  const capture = harness()
  const calls = []
  let source
  const dispose = () => {}
  const thread = 'btw-00000000-0000-0000-0000-000000000001'
  ctx.provide('sidebarRight', capture.sidebarRight)
  ctx.provide('sidebarRightTabs', { register: () => dispose })
  ctx.provide('slots', { inject: (_, install) => install(), register: () => dispose })
  ctx.provide('locale', { register: () => dispose, bind: () => key => key })
  ctx.provide('inputTriggers', { registerSource: value => { source = value; return dispose } })
  const sessionsFiber = ctx.plugin(StrictSessions)
  await sessionsFiber
  ctx.provide('connection', {
    interactions: 'none',
    rpc: {
      open() { assert.fail('unexpected stream') },
      async call(path, endpoint, payload) {
        calls.push({ path, endpoint, args: { ...payload.args } })
        return { ok: true, value: { id: thread } }
      },
    },
  })
  await ctx.plugin(TypertRegistry)
  const gatewayFiber = ctx.plugin(gateway)
  await gatewayFiber
  const pluginFiber = ctx.plugin({ inject, apply: scope => mountClient(scope, {}) })
  try {
    await pluginFiber
    assert.ok(source)
    assert.equal(source.matchSpace({ sessionId: 'main' }, '/btw').claim.token, '/btw ')
    capture.mounted.set('subagent')
    assert.equal(source.matchSpace({ sessionId: 'subagent' }, '/btw'), undefined)
    assert.equal(await source.matchEnter({ sessionId: 'subagent' }, '/btw test', new AbortController().signal, { attachments: 0 }), undefined)
    capture.mounted.set('main')
    const { claim } = await source.matchEnter({ sessionId: 'main' }, '/btw test', new AbortController().signal, { attachments: 0 })
    assert.equal((await claim.submit('test')).kind, 'success')
    assert.equal(calls.length, 1)
    const [{ path, endpoint, args }] = calls
    assert.equal(path, '/api')
    assert.equal(endpoint, 'btw/submitCreate')
    assert.equal(args.agentId, 'main')
    assert.equal(args.question, 'test')
    assert.match(args.submissionId, /^[a-f0-9]{32}$/u)
    // Open BTW tab, switch to plugin panel (mounted = undefined), then dispose pluginFiber.
    capture.sidebarRight.openTabIn('main', 'kabxx-btw')
    capture.mounted.set(undefined)
  } finally {
    await pluginFiber.dispose()
    await gatewayFiber.dispose()
    await sessionsFiber.dispose()
  }
  assert.equal(capture.sidebarRight.tabsIn('main').some(tab => tab.kind === 'kabxx-btw'), false)
})
