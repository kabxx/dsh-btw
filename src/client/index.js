import { PACKAGE_NAME, TYPERT_REMOTE } from '../shared/wire.js'
import { createViews, mountStyles } from './views.js'
import en from '../../locale/en.json' with { type: 'json' }
import zh from '../../locale/zh.json' with { type: 'json' }

const plugin = PACKAGE_NAME
const tabKind = 'kabxx-btw'
const namespace = 'dshBtw'
const voiceBundle = '@deepseek-ai/dsh-experimental-voice-input-bundle'
const defaultPerformanceUsage = 'detailed'
const microphonePreference = 'dsh.voice-input.microphone'
const cardPreferencePrefix = 'dsh.btw.card.'
const emptyDraft = { text: '', revision: 0, saving: false }

// The installed Voice Input client persists a raw { id, label } snapshot.
// Read it when recording starts, so a settings change applies to the next click.
function getMicrophoneDevice() {
  try {
    const device = JSON.parse(globalThis.localStorage?.getItem(microphonePreference) ?? 'null')
    if (typeof device?.id === 'string' && typeof device.label === 'string') return device.id
  } catch { /* Unavailable browser storage follows the system input. */ }
  return ''
}

export const inject = ['slots', 'locale', 'remote', 'inputTriggers', 'sidebarRightTabs', 'sidebarRight']

export function unwrap(result) {
  if (result.ok) return result.value
  const error = new Error(result.error?.message ?? 'BTW request failed')
  error.code = result.error?.code
  throw error
}

function base64(bytes) {
  let binary = ''
  for (let offset = 0; offset < bytes.length; offset += 8192) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + 8192))
  }
  return btoa(binary)
}

function newSubmissionId() {
  return Array.from(globalThis.crypto.getRandomValues(new Uint8Array(16)),
    byte => byte.toString(16).padStart(2, '0')).join('')
}

function readSessions(ctx) {
  return typeof ctx.get === 'function' ? ctx.get('sessions') : ctx.sessions
}

export function makeController(ctx) {
  const sidebar = ctx.sidebarRight
  const listeners = new Set()
  const draftListeners = new Set()
  const drafts = new Map()
  const activeStreams = new Set()
  const threadStreams = new Set()
  let session = sidebar.mounted.getSnapshot()
  let snapshot = {
    sessionId: session, cards: {}, panes: new Map(), notice: {}, dictationAvailable: false, speechMounted: false,
    speechSettings: null, listRevision: 0, performanceUsage: defaultPerformanceUsage,
  }
  let selectionRevision = 0
  let restoreAttempt
  let lastListOpen = 0
  const cardIds = new Map()
  const lastAcceptedCards = new Map()
  let lastCardRequest = 0
  let speechCatalog
  let speechRemote
  let sessions = readSessions(ctx)
  let disposed = false
  let closeQueued = false

  function isSubagent(id) {
    const service = sessions ?? readSessions(ctx)
    return service?.subagentAddress?.(id) !== undefined
  }

  function supportsSession(id) {
    return !disposed && id !== undefined && session === id && !isSubagent(id)
  }

  function publish(next) {
    if (disposed) return
    snapshot = { ...snapshot, ...next }
    for (const listener of [...listeners]) listener()
  }

  function closeTabs(id) {
    if (id === undefined) return
    for (const tab of sidebar.tabsIn(id)) {
      if (tab.kind === tabKind) sidebar.closeIn(id, tab.id)
    }
  }

  // DSH retains its own expanded state and active tab for each Session.
  function pruneRestored() {
    if (disposed || session === undefined) return
    const tabs = snapshot.panes.get(session)
    for (const tab of sidebar.tabsIn(session)) {
      if (tab.kind === tabKind && tabs?.get(tab.id) === null) sidebar.closeIn(session, tab.id)
    }
  }

  function queuePrune() {
    if (closeQueued) return
    closeQueued = true
    queueMicrotask(() => {
      closeQueued = false
      pruneRestored()
    })
  }

  function syncTabs(restoring = false) {
    const panes = new Map()
    for (const { sessionId, tabId, kind } of sidebar.openTabs.getSnapshot()) {
      if (kind !== tabKind) continue
      let tabs = panes.get(sessionId)
      if (!tabs) {
        tabs = new Map()
        panes.set(sessionId, tabs)
      }
      const previous = snapshot.panes.get(sessionId)?.get(tabId)
      if (previous !== undefined) tabs.set(tabId, previous)
      else tabs.set(tabId, restoring ? null : listPane())
    }
    publish({ panes })
  }

  function listPane(focusId) { return { id: null, listOpenedAt: ++lastListOpen, focusId } }

  function navigatePane(sessionId, tabId, id, focusId) {
    const panes = new Map(snapshot.panes)
    const tabs = new Map(panes.get(sessionId))
    tabs.set(tabId, id === null ? listPane(focusId) : { id })
    panes.set(sessionId, tabs)
    publish({ panes })
  }

  function open(sessionId, id) {
    if (!supportsSession(sessionId)) return false
    sidebar.openTabIn(sessionId, tabKind)
    const tab = sidebar.active()
    if (!supportsSession(sessionId) || !sidebar.isExpanded() || tab?.kind !== tabKind) return false
    navigatePane(sessionId, tab.id, id)
    return true
  }

  function cardIdFor(sessionId) {
    if (!cardIds.has(sessionId)) {
      let id = null
      try { id = globalThis.localStorage?.getItem(cardPreferencePrefix + sessionId) ?? null }
      catch { /* The current page can still remember the card in memory. */ }
      cardIds.set(sessionId, id)
    }
    return cardIds.get(sessionId)
  }

  function rememberCard(sessionId, id) {
    cardIds.set(sessionId, id)
    try { globalThis.localStorage?.setItem(cardPreferencePrefix + sessionId, id) }
    catch { /* The current page can still remember the card in memory. */ }
  }

  function forgetCard(sessionId, id) {
    cardIds.set(sessionId, null)
    try {
      const storage = globalThis.localStorage
      const key = cardPreferencePrefix + sessionId
      if (storage?.getItem(key) === id) storage.removeItem(key)
    } catch { /* The current page can still dismiss the card in memory. */ }
  }

  function dismissCard(sessionId, id) {
    if (snapshot.cards[sessionId]?.id !== id) return
    forgetCard(sessionId, id)
    const cards = { ...snapshot.cards }
    delete cards[sessionId]
    publish({ cards })
  }

  function restoreCard(sessionId, reconnected = false) {
    if (!supportsSession(sessionId) || snapshot.cards[sessionId]) return
    const id = cardIdFor(sessionId)
    if (!id) return
    const revision = selectionRevision
    if (restoreAttempt?.revision === revision && restoreAttempt.id === id) {
      if (reconnected) restoreAttempt.retryOnFailure = true
      return restoreAttempt.promise
    }
    const attempt = { revision, id, retryOnFailure: false }
    restoreAttempt = attempt
    const stillCurrent = () => !disposed && selectionRevision === revision && cardIdFor(sessionId) === id
    attempt.promise = Promise.resolve().then(async () => {
      let failed = false
      try {
        if (!stillCurrent()) return
        const detail = unwrap(await ctx.remote.btw.get(sessionId, id))
        if (stillCurrent() && detail.id === id && detail.sessionId === sessionId && !snapshot.cards[sessionId]) {
          publish({ cards: { ...snapshot.cards, [sessionId]: detail } })
        }
      } catch (error) {
        if (!stillCurrent()) return
        if (error?.code === 'btw/not-found') forgetCard(sessionId, id)
        else failed = true
      } finally {
        if (restoreAttempt === attempt) restoreAttempt = undefined
      }
      // The reconnect can arrive before the failed request has settled.
      if (failed && attempt.retryOnFailure && stillCurrent()) await restoreCard(sessionId)
    })
    return attempt.promise
  }

  const disposeConnection = ctx.on('connection/reset', () => { void restoreCard(session, true) })

  const disposeSelection = sidebar.mounted.subscribe(() => {
    const current = sidebar.mounted.getSnapshot()
    if (current === session) return
    session = current
    selectionRevision += 1
    const panes = new Map(snapshot.panes)
    const tabs = panes.get(session)
    if (tabs) panes.set(session, new Map([...tabs].map(([tabId, pane]) => [tabId, pane && { ...pane, restored: true }])))
    publish({ sessionId: session, cards: {}, panes, notice: {} })
    queuePrune()
  })
  const disposeInventory = sidebar.openTabs.subscribe(() => {
    syncTabs()
    queuePrune()
  })
  // DSH seeds this inventory with tabs saved before this page opened.
  syncTabs(true)
  queuePrune()

  function observe(start, settled, onNext, onError) {
    const controller = new AbortController()
    activeStreams.add(controller)
    void (async () => {
      let stream
      let last
      try {
        stream = start(controller.signal)
        for await (const value of stream) {
          last = value
          if (!controller.signal.aborted) onNext(value)
        }
        if (!controller.signal.aborted && (!last || !settled(last))) {
          onError?.(new Error('BTW stream ended before the reply settled'))
        }
      } catch (error) {
        if (!controller.signal.aborted) onError?.(error)
      } finally {
        activeStreams.delete(controller)
        stream?.dispose?.()
      }
    })()
    return () => controller.abort()
  }

  function draftKey(sessionId, id) { return JSON.stringify([sessionId, id]) }

  function getDraft(sessionId, id) { return drafts.get(draftKey(sessionId, id)) ?? emptyDraft }

  function publishDraft(sessionId, id, value) {
    if (disposed) return
    drafts.set(draftKey(sessionId, id), value)
    for (const listener of [...draftListeners]) listener()
  }

  return {
    subscribe(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    getSnapshot: () => snapshot,
    subscribeDrafts(listener) {
      draftListeners.add(listener)
      return () => draftListeners.delete(listener)
    },
    getDraft,
    clearGeneratingNotice(sessionId, id) {
      const draft = getDraft(sessionId, id)
      if (draft.error === 'stillGenerating') publishDraft(sessionId, id, { ...draft, error: undefined })
    },
    setDraft(sessionId, id, text) {
      const draft = getDraft(sessionId, id)
      publishDraft(sessionId, id, { ...draft, text, revision: draft.revision + 1, error: undefined, submissionId: undefined })
    },
    async submitDraft(sessionId, id) {
      const draft = getDraft(sessionId, id)
      if (disposed || draft.saving || !draft.text.trim()) return undefined
      const submissionId = draft.submissionId ?? newSubmissionId()
      publishDraft(sessionId, id, { ...draft, submissionId, saving: true, error: undefined })
      try {
        const receipt = unwrap(await ctx.remote.btw.submitFollowup(sessionId, id, draft.text, submissionId))
        if (disposed) return undefined
        const current = getDraft(sessionId, id)
        const remaining = current.revision === draft.revision
          ? { text: '', revision: current.revision + 1, submissionId: undefined } : {}
        publishDraft(sessionId, id, { ...current, ...remaining, saving: false, receipt })
        return receipt
      } catch (error) {
        const messageKey = error?.code === 'btw/context-overflow' ? 'contextOverflow'
          : error?.code === 'btw/generating' ? 'stillGenerating'
          : error?.code === 'btw/snapshot-unavailable' ? 'snapshotUnavailable' : 'sendFailed'
        publishDraft(sessionId, id, { ...getDraft(sessionId, id), saving: false, error: messageKey })
        throw error
      }
    },
    openList: id => open(id, null),
    openDetail: (sessionId, id) => open(sessionId, id),
    moveCardToSidebar(sessionId, id) {
      if (snapshot.cards[sessionId]?.id !== id || !open(sessionId, id)) return false
      dismissCard(sessionId, id)
      return true
    },
    navigate(sessionId, tabId, id) {
      const pane = snapshot.panes.get(sessionId)?.get(tabId)
      if (!disposed && session === sessionId && pane) {
        navigatePane(sessionId, tabId, id, pane.id)
      }
    },
    supportsSession,
    setSessions(next) { sessions = next },
    restoreCard,
    dismiss: dismissCard,
    async createCard(id, question) {
      if (!supportsSession(id)) {
        const error = new Error('Side questions are unavailable in this session')
        error.code = 'btw/session-unavailable'
        throw error
      }
      const submissionId = newSubmissionId()
      const request = ++lastCardRequest
      const detail = unwrap(await ctx.remote.btw.submitCreate(id, question, submissionId))
      if (disposed) return
      const listRevision = snapshot.listRevision + 1
      if (request <= (lastAcceptedCards.get(id) ?? 0)) {
        if (session === id) publish({ listRevision })
        return
      }
      lastAcceptedCards.set(id, request)
      rememberCard(id, detail.id)
      if (session === id) publish({ cards: { ...snapshot.cards, [id]: detail }, listRevision })
    },
    async call(name, ...args) { return unwrap(await ctx.remote.btw[name](...args)) },
    watch(sessionId, id, onNext, onError) {
      return observe(signal => ctx.remote.btw.watch(sessionId, id, null, signal),
        detail => detail.turns.at(-1)?.status !== 'generating' && !detail.turns[0]?.saveError, onNext, onError)
    },
    watchThread(sessionId, id, onNext, onError) {
      const stream = ctx.remote.$stream({
        name: 'BTW thread',
        open: signal => ctx.remote.btw.watchThread(sessionId, id, signal),
        ended: () => new Error('BTW thread stream ended'),
        carrierFailed: onError,
      })
      let stopped = false
      threadStreams.add(stream)
      void (async () => {
        try {
          for await (const item of stream) {
            if (stream.signal.aborted) return
            onNext(item.value)
            item.accept()
          }
        } catch (error) {
          if (!stopped && !disposed) onError(error)
        } finally {
          threadStreams.delete(stream)
        }
      })()
      return () => {
        stopped = true
        void stream.dispose()
      }
    },
    pruneRestored,
    setPerformanceUsage(value) {
      const performanceUsage = value === 'compact' ? value : defaultPerformanceUsage
      if (performanceUsage !== snapshot.performanceUsage) publish({ performanceUsage })
    },
    setSpeechCatalog(catalog, remote) {
      speechCatalog = catalog
      speechRemote = remote
      const model = catalog?.selection?.providerId
      const provider = catalog?.providers?.find(item => item.id === model)
      const available = provider !== undefined && ['ready', 'standby', 'waking'].includes(provider.preparation?.phase)
      const speechMounted = remote !== undefined
      if (available !== snapshot.dictationAvailable || speechMounted !== snapshot.speechMounted) {
        publish({ dictationAvailable: available, speechMounted })
      }
    },
    setSpeechSettings(speechSettings) { publish({ speechSettings }) },
    beginDictation() {
      const catalog = speechCatalog
      const speech = speechRemote
      if (!speech || !catalog?.selection || !snapshot.dictationAvailable) return undefined
      const { selection, maxDurationSeconds, maxAudioBytes } = catalog
      const microphoneId = getMicrophoneDevice()
      return {
        maxDurationSeconds,
        constraints: {
          audio: {
            echoCancellation: true, noiseSuppression: true,
            ...(microphoneId && { deviceId: { exact: microphoneId } }),
          },
          video: false,
        },
        async transcribe(blob, signal) {
          if (blob.size > maxAudioBytes) {
            const error = new Error('Recording is too large')
            error.code = 'btw/recording-too-large'
            throw error
          }
          signal.throwIfAborted()
          const audioBase64 = base64(new Uint8Array(await blob.arrayBuffer()))
          signal.throwIfAborted()
          return unwrap(await speech.transcribe({ audioBase64, ...selection }, signal)).text
        },
      }
    },
    dispose() {
      disposed = true
      disposeConnection()
      disposeSelection()
      disposeInventory()
      const sessionsToClose = new Set(snapshot.panes.keys())
      for (const entry of sidebar.openTabs.getSnapshot()) {
        if (entry.kind === tabKind) sessionsToClose.add(entry.sessionId)
      }
      if (session !== undefined) sessionsToClose.add(session)
      for (const id of sessionsToClose) closeTabs(id)
      for (const controller of activeStreams) controller.abort()
      for (const stream of threadStreams) void stream.dispose()
      listeners.clear()
      draftListeners.clear()
      drafts.clear()
    },
  }
}

export function makeSource(controller, t, icon) {
  const command = 'btw'
  const localizedCommand = '侧问'
  const supportedCommands = new Set([command, localizedCommand])
  const canUse = session => controller.supportsSession(session?.sessionId)
  const claim = (sessionId, spelling) => ({
    claim: {
      name: command, token: `/${spelling} `, hint: t('commandHint'), attachments: false,
      async submit(args) {
        if (!controller.supportsSession(sessionId)) {
          return { kind: 'error', text: t('sidebarUnavailable') }
        }
        const question = args.trim()
        if (question) {
          try {
            await controller.createCard(sessionId, question)
          } catch (error) {
            switch (error?.code) {
              case 'btw/session-unavailable': return { kind: 'error', text: t('sidebarUnavailable') }
              case 'btw/session-not-saved': return { kind: 'error', text: t('sessionNotSaved') }
              case 'btw/model-unavailable': return { kind: 'error', text: t('modelUnavailable') }
              case 'btw/save-failed': return { kind: 'error', text: t('saveFailed') }
              default: throw error
            }
          }
        } else if (!controller.openList(sessionId)) {
          return { kind: 'error', text: t('sidebarUnavailable') }
        }
        return { kind: 'success' }
      },
    },
  })
  return {
    trigger: '/', name: plugin, showGroupTitle: false,
    async candidates(session, { query, position }) {
      if (!canUse(session)) return []
      const label = t('commandLabel')
      const search = query.toLowerCase()
      return position === 'leading' && (command.startsWith(search) || label.toLowerCase().startsWith(search))
        ? [{ name: command, label, description: t('commandDescription'), icon }] : []
    },
    onPick({ session, position, candidate }) {
      if (position === 'leading' && candidate.name === command && canUse(session)) {
        const preferred = t('commandSpelling')
        return claim(session.sessionId, supportedCommands.has(preferred) ? preferred : command)
      }
    },
    matchSpace(session, token) {
      const spelling = token.slice(1)
      if (token.startsWith('/') && supportedCommands.has(spelling) && canUse(session)) {
        return claim(session.sessionId, spelling)
      }
    },
    async matchClaim(session, token, signal) {
      signal.throwIfAborted()
      const spelling = token.slice(1)
      if (token.startsWith('/') && supportedCommands.has(spelling) && canUse(session)) {
        return claim(session.sessionId, spelling).claim
      }
    },
    async matchEnter(session, line, signal, envelope) {
      const spelling = /^\/(\S+)/u.exec(line)?.[1]
      if (!supportedCommands.has(spelling) || !canUse(session)) return undefined
      signal.throwIfAborted()
      if (envelope.attachments) throw new Error(t('textOnly'))
      return claim(session.sessionId, spelling)
    },
  }
}

export async function mountClient(ctx, React) {
  const disposeRemote = await ctx.remote.$mount(TYPERT_REMOTE)
  ctx.effect(() => disposeRemote)
  await ctx.inject(['remote', 'remote.btw'], scope => mountFeatures(scope, React))
}

export function observeSpeech(remote, controller) {
  const speech = remote.speech
  let disposed = false
  const unavailable = () => {
    if (!disposed) controller.setSpeechCatalog(undefined, speech)
  }
  unavailable()
  const stream = remote.$stream({
    name: 'BTW speech readiness',
    open: signal => speech.follow(signal),
    ended: accepted => {
      unavailable()
      // Readiness stays subscribed after an accepted baseline, including a clean Host stream close.
      if (accepted) stream.restart()
      return new Error('BTW speech readiness stream ended')
    },
    carrierFailed: unavailable,
  })
  const observing = (async () => {
    try {
      for await (const item of stream) {
        if (disposed) break
        controller.setSpeechCatalog(item.value, speech)
        item.accept()
      }
    } catch {
      unavailable()
    }
  })()
  return async () => {
    disposed = true
    controller.setSpeechCatalog(undefined)
    await stream.dispose()
    await observing
  }
}

function mountFeatures(ctx, React) {
  ctx.effect(() => mountStyles())
  ctx.effect(() => ctx.locale.register(namespace, { en: en.ui, zh: zh.ui }))
  const t = ctx.locale.bind(namespace)
  const controller = makeController(ctx)
  ctx.effect(() => controller.dispose)
  const { Dock, Pane, TabTitle, CommandIcon } = createViews(React)
  ctx.effect(() => ctx.sidebarRightTabs.register({ id: plugin, kind: tabKind, title: () => t('title') }))
  ctx.effect(() => ctx.slots.inject('sidebar.right.pane.tab.title', () => ctx.slots.register({
    name: 'sidebar.right.pane.tab.title', key: plugin,
  }, TabTitle)))
  ctx.effect(() => ctx.slots.inject('conversation.input.dock', () => ctx.slots.register({
    name: 'conversation.input.dock', id: 'kabxx-btw-dock', order: 15, locale: namespace,
  }, props => {
    React.useLayoutEffect(() => { controller.pruneRestored() }, [props.sessionId])
    return React.createElement(Dock, { ...props, controller, t: props.t ?? t })
  })))
  ctx.effect(() => ctx.slots.inject('sidebar.right.pane.tab', () => ctx.slots.register({
    name: 'sidebar.right.pane.tab', key: plugin, locale: namespace,
  }, props => React.createElement(Pane, { ...props, controller, t: props.t ?? t }))))
  ctx.effect(() => ctx.inputTriggers.registerSource(makeSource(controller, t, CommandIcon)))
  ctx.inject(['sessions'], scope => {
    scope.effect(() => {
      controller.setSessions(scope.sessions)
      return () => controller.setSessions(undefined)
    })
  })
  ctx.inject(['configForms'], scope => {
    scope.effect(() => {
      const chatSettings = scope.configForms.get('ui-chat')
      const sync = () => controller.setPerformanceUsage(chatSettings.getSnapshot().value?.performanceUsage)
      const unsubscribe = chatSettings.subscribe(sync)
      sync()
      return () => {
        unsubscribe()
        controller.setPerformanceUsage(defaultPerformanceUsage)
      }
    })
  })
  ctx.inject(['pluginNavigation'], scope => {
    scope.effect(() => {
      const navigation = scope.pluginNavigation
      controller.setSpeechSettings(() => navigation.openBundle(voiceBundle))
      return () => controller.setSpeechSettings(null)
    })
  })
  ctx.inject(['remote.speech'], scope => {
    scope.effect(() => observeSpeech(scope.remote, controller))
  })
}
