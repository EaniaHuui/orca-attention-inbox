import type { OrcaWorkerApi } from 'orca/worker'
import type { JsonValue } from 'orca/host'
import { randomUUID } from 'node:crypto'
import {
  discoverAllSources,
  openBotChatTab,
  openPluginSidebar,
  readFullBotItemContent,
  readFullSessionContent,
  sendChatMessage
} from './orca-cli'
import {
  applyItemNote,
  applyUserAction,
  createEmptyPersistedState,
  DEFAULT_SETTINGS,
  formatDecisionReplyText,
  formatStatusBar,
  normalizePersistedState,
  reconcileInbox
} from './state-engine'
import {
  openUrlInBrowser,
  startLocalWebServer,
  type LocalWebServerHandle
} from './web-server'
import type {
  ActiveWorkspaceContext,
  CustomTodo,
  InboxItem,
  InboxSnapshot,
  PersistedState,
  PluginSettings,
  RawDiscoveryBundle
} from './types'
import type { DecisionAnswerInput } from './protocol'

const STORAGE_KEY = 'attentionInbox.state.v1'

let pollTimer: ReturnType<typeof setInterval> | null = null
let debounceTimer: ReturnType<typeof setTimeout> | null = null
let pinTimer: ReturnType<typeof setTimeout> | null = null
let activeWebServer: LocalWebServerHandle | null = null

export interface WorkerDeps {
  discover?: (includePairedEnvironments: boolean) => Promise<RawDiscoveryBundle>
  readSession?: (sessionId: string, env?: string) => Promise<string>
  readBotItem?: (uid: string, env?: string) => Promise<string>
  sendChat?: (sessionId: string, text: string, env?: string) => Promise<{ ok: boolean; error?: string }>
  openBotChat?: (botName: string, chatId: string, env?: string) => Promise<{ ok: boolean; error?: string }>
  openSidebar?: () => Promise<void>
  openBrowser?: (url: string) => Promise<void>
  now?: () => number
  disableBackgroundTimers?: boolean
}

async function readSettings(orca: OrcaWorkerApi): Promise<PluginSettings> {
  try {
    const raw = await orca.settings.get()
    return {
      pinSidebar:
        typeof raw.pinSidebar === 'boolean' ? raw.pinSidebar : DEFAULT_SETTINGS.pinSidebar,
      webPort:
        typeof raw.webPort === 'number'
          ? Math.max(1024, Math.min(65535, Math.round(raw.webPort)))
          : DEFAULT_SETTINGS.webPort,
      pollIntervalSec:
        typeof raw.pollIntervalSec === 'number'
          ? Math.max(5, Math.min(300, Math.round(raw.pollIntervalSec)))
          : DEFAULT_SETTINGS.pollIntervalSec,
      escalationMinutes:
        typeof raw.escalationMinutes === 'number'
          ? Math.max(5, Math.min(480, Math.round(raw.escalationMinutes)))
          : DEFAULT_SETTINGS.escalationMinutes,
      notifyOnDecision:
        typeof raw.notifyOnDecision === 'boolean'
          ? raw.notifyOnDecision
          : DEFAULT_SETTINGS.notifyOnDecision,
      notifyOnEscalation:
        typeof raw.notifyOnEscalation === 'boolean'
          ? raw.notifyOnEscalation
          : DEFAULT_SETTINGS.notifyOnEscalation,
      notifyOnReminderDue:
        typeof raw.notifyOnReminderDue === 'boolean'
          ? raw.notifyOnReminderDue
          : DEFAULT_SETTINGS.notifyOnReminderDue,
      notifyOnReview:
        typeof raw.notifyOnReview === 'boolean'
          ? raw.notifyOnReview
          : DEFAULT_SETTINGS.notifyOnReview,
      includePairedEnvironments:
        typeof raw.includePairedEnvironments === 'boolean'
          ? raw.includePairedEnvironments
          : DEFAULT_SETTINGS.includePairedEnvironments,
      ignoredProjects:
        typeof raw.ignoredProjects === 'string'
          ? raw.ignoredProjects
          : DEFAULT_SETTINGS.ignoredProjects
    }
  } catch {
    return { ...DEFAULT_SETTINGS }
  }
}

async function readFocusedWorkspace(
  orca: OrcaWorkerApi,
  raw: RawDiscoveryBundle | null
): Promise<ActiveWorkspaceContext | null> {
  try {
    const ctx = await orca.host.call('workspace.readContext')
    if (!ctx) return null
    const matched = raw?.workspaces.find((w) => w.workspaceId === ctx.workspaceId)
    return {
      workspaceId: ctx.workspaceId ?? null,
      displayName: ctx.displayName || matched?.displayName || '当前工作区',
      branch: ctx.branch || matched?.branch || '',
      project: matched?.repo ?? null,
      botName: matched?.botName ?? null,
      hostId: matched?.hostId ?? 'local',
      hostName: matched?.hostName ?? raw?.hosts.find((h) => h.id === 'local')?.name ?? '本机'
    }
  } catch {
    return null
  }
}

export function createWorkerActivator(deps: WorkerDeps = {}) {
  const discoverFn = deps.discover ?? discoverAllSources
  const readSessionFn = deps.readSession ?? readFullSessionContent
  const readBotItemFn = deps.readBotItem ?? readFullBotItemContent
  const sendChatFn = deps.sendChat ?? sendChatMessage
  const openBotChatFn = deps.openBotChat ?? openBotChatTab
  const openSidebarFn = deps.openSidebar ?? (() => openPluginSidebar('inbox'))
  const openBrowserFn = deps.openBrowser ?? openUrlInBrowser
  const nowFn = deps.now ?? Date.now

  return async function activate(orca: OrcaWorkerApi): Promise<void> {
    let settings = await readSettings(orca)
    let persisted: PersistedState = normalizePersistedState(
      await orca.storage.get(STORAGE_KEY).catch(() => null)
    )
    let lastRaw: RawDiscoveryBundle = {
      hosts: [{ id: 'local', name: '本机', kind: 'local', status: 'online' }],
      workspaces: [],
      botChats: [],
      botDecisions: []
    }
    let lastSnapshot: InboxSnapshot = {
      updatedAt: 0,
      syncing: true,
      lastError: null,
      hosts: lastRaw.hosts,
      items: [],
      counts: { decision: 0, review: 0, todo: 0, working: 0, archived: 0, escalated: 0, due: 0 },
      focusedWorkspace: null,
      escalationMinutes: settings.escalationMinutes,
      pinSidebar: settings.pinSidebar,
      webUrl: null
    }
    let inFlightSync: Promise<InboxSnapshot> | null = null
    let lastWorkspaceId: string | null = null
    let lastPinOpenAt = 0

    function toStrictJson<T>(value: T): T {
      return JSON.parse(JSON.stringify(value)) as T
    }

    async function savePersisted(next: PersistedState): Promise<void> {
      persisted = next
      try {
        await orca.storage.set(STORAGE_KEY, toStrictJson(next) as unknown as JsonValue)
      } catch (err) {
        orca.log(`storage save error: ${err instanceof Error ? err.message : String(err)}`)
      }
    }

    async function publish(snapshot: InboxSnapshot): Promise<void> {
      const clean = toStrictJson(snapshot)
      lastSnapshot = clean
      const bar = formatStatusBar(clean.counts)
      try {
        await orca.host.call('statusBar.update', {
          id: 'summary',
          text: bar.text,
          tone: bar.tone,
          tooltip: bar.tooltip
        })
      } catch {
        // Ignore in headless/test hosts without status bar
      }
      try {
        orca.panels.post('inbox.updated', clean)
      } catch {
        // Ignore when no panels are open
      }
      try {
        activeWebServer?.broadcast(clean)
      } catch {
        // Ignore web broadcast errors
      }
    }

    async function recomputeFromCache(lastError: string | null = null): Promise<InboxSnapshot> {
      const focused = await readFocusedWorkspace(orca, lastRaw)
      const res = reconcileInbox({
        raw: lastRaw,
        prevPersisted: persisted,
        settings,
        focusedWorkspace: focused,
        now: nowFn(),
        lastError,
        webUrl: activeWebServer?.url ?? null
      })
      if (res.persistedChanged) {
        await savePersisted(res.persisted)
      } else {
        persisted = res.persisted
      }
      for (const n of res.notifications) {
        void orca.host.call('notifications.show', { title: n.title, body: n.body }).catch(() => {})
      }
      await publish(res.snapshot)
      return lastSnapshot
    }

    async function syncAll(): Promise<InboxSnapshot> {
      if (inFlightSync) return inFlightSync
      inFlightSync = (async () => {
        try {
          settings = await readSettings(orca)
          lastRaw = await discoverFn(settings.includePairedEnvironments)
          return await recomputeFromCache(null)
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err)
          orca.log(`sync failed: ${message}`)
          return await recomputeFromCache(message)
        } finally {
          inFlightSync = null
        }
      })()
      return inFlightSync
    }

    function scheduleSync(delayMs = 500): void {
      if (deps.disableBackgroundTimers) return
      if (debounceTimer) clearTimeout(debounceTimer)
      debounceTimer = setTimeout(() => {
        debounceTimer = null
        void syncAll()
      }, delayMs)
    }

    function restartPollTimer(): void {
      if (deps.disableBackgroundTimers) return
      if (pollTimer) clearInterval(pollTimer)
      pollTimer = setInterval(() => {
        void syncAll()
      }, settings.pollIntervalSec * 1000)
    }

    function findItem(itemId: string): InboxItem | undefined {
      return lastSnapshot.items.find((it) => it.id === itemId)
    }

    async function resolveDesktopWorkspaceId(item: InboxItem): Promise<string | null> {
      if (!item.environmentSelector) return item.workspaceId
      try {
        const res = await orca.host.call('workspace.list')
        const runtimePrefix = `runtime:${item.environmentSelector}`
        const candidates = res.workspaces.filter((w) => w.hostId === runtimePrefix)
        const exact =
          candidates.find((w) => item.workspaceId && w.id === item.workspaceId) ??
          candidates.find(
            (w) => item.botName && w.name.toLowerCase() === item.botName.toLowerCase()
          ) ??
          candidates.find(
            (w) =>
              item.worktreeName &&
              w.name === item.worktreeName &&
              (!item.project || w.project === item.project)
          ) ??
          candidates.find((w) => item.branch && w.branch === item.branch && w.project === item.project)
        return exact?.id ?? item.workspaceId
      } catch {
        return item.workspaceId
      }
    }

    async function handleOpenItem(itemId: string): Promise<{ ok: boolean; message?: string }> {
      const item = findItem(itemId)
      if (!item) return { ok: false, message: '未找到该条记录，可能已被清理' }
      try {
        const targetWorkspaceId = await resolveDesktopWorkspaceId(item)

        if (item.botName && item.botChatId) {
          if (targetWorkspaceId) {
            await orca.host.call('workspace.open', { workspaceId: targetWorkspaceId }).catch(() => {})
          }
          const res = await openBotChatFn(item.botName, item.botChatId, item.environmentSelector)
          if (res.ok) return { ok: true }
          if (targetWorkspaceId) {
            await orca.host.call('workspace.open', { workspaceId: targetWorkspaceId })
            return { ok: true }
          }
          return { ok: false, message: res.error || '无法打开该 Bot 对话' }
        }

        if (item.terminalId && !item.environmentSelector) {
          const focusRes = await orca.host
            .call('terminal.focus', { terminalId: item.terminalId })
            .catch(() => ({ focused: false }))
          if (focusRes.focused) return { ok: true }
        }

        if (targetWorkspaceId) {
          await orca.host.call('workspace.open', { workspaceId: targetWorkspaceId })
          return { ok: true }
        }

        return { ok: false, message: '未找到可跳转的目标工作区或对话' }
      } catch (err) {
        return { ok: false, message: err instanceof Error ? err.message : String(err) }
      }
    }

    async function handleReadFull(itemId: string): Promise<{ content: string; source: string }> {
      const item = findItem(itemId)
      if (!item) return { content: '未找到该条记录', source: 'none' }

      if (item.sourceKind === 'custom-todo') {
        const parts = [`### ${item.title}`]
        if (item.note) parts.push(item.note)
        return { content: parts.join('\n\n'), source: 'todo' }
      }

      if (item.sourceKind === 'bot-decision' && item.botItemUid) {
        const content = await readBotItemFn(item.botItemUid, item.environmentSelector)
        return { content, source: 'bot-item' }
      }

      if (item.orcaSessionId) {
        const content = await readSessionFn(item.orcaSessionId, item.environmentSelector)
        return { content, source: 'session' }
      }

      const fallback = [
        item.lastAsked ? `**你上次问**：${item.lastAsked}` : '',
        item.lastSaid ? `**最新回复**：\n\n${item.lastSaid}` : '（暂无完整记录）'
      ]
        .filter(Boolean)
        .join('\n\n')
      return { content: fallback, source: 'summary' }
    }

    async function handleReply(
      itemId: string,
      text: string
    ): Promise<{ ok: boolean; message?: string; snapshot?: InboxSnapshot }> {
      const trimmed = text.trim()
      if (!trimmed) return { ok: false, message: '回复内容不能为空' }
      const item = findItem(itemId)
      if (!item) return { ok: false, message: '未找到该条记录' }

      if (item.sessionKind === 'terminal' && item.terminalId && !item.environmentSelector) {
        await orca.host.call('terminal.sendText', {
          terminalId: item.terminalId,
          text: trimmed,
          enter: true
        })
      } else if (item.orcaSessionId) {
        const res = await sendChatFn(item.orcaSessionId, trimmed, item.environmentSelector)
        if (!res.ok) return { ok: false, message: res.error || '发送回复失败' }
      } else {
        return { ok: false, message: '该条目暂不支持原地回复，请点击「直达」前往处理' }
      }

      const next = applyUserAction(
        persisted,
        item,
        { itemId, action: 'archive' },
        item.lastActivityAt || nowFn()
      )
      await savePersisted(next)
      scheduleSync(1200)
      const snap = await recomputeFromCache(null)
      return { ok: true, snapshot: snap }
    }

    async function handleDecide(
      itemId: string,
      answers: DecisionAnswerInput[],
      comment?: string
    ): Promise<{ ok: boolean; message?: string; snapshot?: InboxSnapshot }> {
      const item = findItem(itemId)
      if (!item) return { ok: false, message: '未找到该决策事项' }
      const replyText = formatDecisionReplyText(answers, comment)
      if (!replyText) return { ok: false, message: '请至少选择一个选项或填写批复意见' }

      if (!item.orcaSessionId) {
        return { ok: false, message: '该决策缺少目标会话 ID，请点击「直达」批复' }
      }

      const res = await sendChatFn(item.orcaSessionId, replyText, item.environmentSelector)
      if (!res.ok) return { ok: false, message: res.error || '提交决策失败' }

      const next = applyUserAction(persisted, item, { itemId, action: 'archive' }, nowFn())
      await savePersisted(next)
      scheduleSync(1500)
      const snap = await recomputeFromCache(null)
      return { ok: true, snapshot: snap }
    }

    async function handleSetState(input: {
      itemId: string
      action: 'archive' | 'review' | 'todo' | 'snooze' | 'unsnooze'
      snoozeUntil?: number
      note?: string
    }): Promise<InboxSnapshot> {
      const item = findItem(input.itemId)
      const next = applyUserAction(persisted, item, input, nowFn())
      await savePersisted(next)
      return await recomputeFromCache(null)
    }

    async function handleSetNote(itemId: string, note: string): Promise<InboxSnapshot> {
      const next = applyItemNote(persisted, itemId, note.trim(), nowFn())
      await savePersisted(next)
      return await recomputeFromCache(null)
    }

    async function handleTodoAdd(input: {
      title: string
      note?: string
      hostId?: string
      hostName?: string
      project?: string
      workspaceId?: string | null
      botName?: string | null
      remindAt?: number | null
    }): Promise<InboxSnapshot> {
      const title = input.title.trim()
      if (!title) return lastSnapshot
      const ts = nowFn()
      const newTodo: CustomTodo = {
        id: randomUUID(),
        title,
        note: input.note?.trim() ?? '',
        hostId: input.hostId || 'local',
        hostName: input.hostName || lastRaw.hosts.find((h) => h.id === 'local')?.name || '本机',
        project: input.project?.trim() || '个人待办',
        workspaceId: input.workspaceId ?? null,
        botName: input.botName ?? null,
        createdAt: ts,
        updatedAt: ts,
        remindAt: input.remindAt ?? null,
        done: false,
        doneAt: null
      }
      const next: PersistedState = {
        ...persisted,
        customTodos: [newTodo, ...persisted.customTodos]
      }
      await savePersisted(next)
      return await recomputeFromCache(null)
    }

    async function handleTodoDelete(todoId: string): Promise<InboxSnapshot> {
      const cleanId = todoId.startsWith('todo:') ? todoId.slice('todo:'.length) : todoId
      const next: PersistedState = {
        ...persisted,
        customTodos: persisted.customTodos.filter((t) => t.id !== cleanId)
      }
      await savePersisted(next)
      return await recomputeFromCache(null)
    }

    async function handleSetPinSidebar(pinned: boolean): Promise<InboxSnapshot> {
      settings = { ...settings, pinSidebar: pinned }
      try {
        await orca.settings.set('pinSidebar', pinned)
      } catch {
        // ignore
      }
      return await recomputeFromCache(null)
    }

    async function ensureWebServer(): Promise<string | null> {
      if (deps.disableBackgroundTimers) return null
      if (activeWebServer) return activeWebServer.url
      try {
        activeWebServer = await startLocalWebServer(settings.webPort, {
          getSnapshot: async (refresh) =>
            refresh || lastSnapshot.updatedAt === 0 ? syncAll() : lastSnapshot,
          openItem: handleOpenItem,
          readFull: handleReadFull,
          reply: handleReply,
          decide: handleDecide,
          setState: handleSetState,
          setNote: handleSetNote,
          todoAdd: handleTodoAdd,
          todoDelete: handleTodoDelete,
          setPinSidebar: handleSetPinSidebar
        })
        orca.log(`local standalone dashboard listening at ${activeWebServer.url}`)
        return activeWebServer.url
      } catch (err) {
        orca.log(`web server start failed: ${err instanceof Error ? err.message : String(err)}`)
        return null
      }
    }

    async function handleOpenWebWindow(): Promise<{ ok: boolean; url: string | null; message?: string }> {
      const url = await ensureWebServer()
      if (!url) {
        return { ok: false, url: null, message: '独立看板服务启动失败' }
      }
      try {
        await openBrowserFn(url)
        return { ok: true, url }
      } catch (err) {
        return {
          ok: false,
          url,
          message: `已启动看板 ${url}，但自动拉起浏览器失败：${err instanceof Error ? err.message : String(err)}`
        }
      }
    }

    // Panel RPC handlers
    orca.panels.handle('inbox.snapshot', async (input) => {
      if (input?.refresh || lastSnapshot.updatedAt === 0) {
        return await syncAll()
      }
      return lastSnapshot
    })
    orca.panels.handle('inbox.open', ({ itemId }) => handleOpenItem(itemId))
    orca.panels.handle('inbox.readFull', ({ itemId }) => handleReadFull(itemId))
    orca.panels.handle('inbox.reply', ({ itemId, text }) => handleReply(itemId, text))
    orca.panels.handle('inbox.decide', ({ itemId, answers, comment }) =>
      handleDecide(itemId, answers, comment)
    )
    orca.panels.handle('inbox.setState', (input) => handleSetState(input))
    orca.panels.handle('inbox.setNote', ({ itemId, note }) => handleSetNote(itemId, note))
    orca.panels.handle('inbox.todoAdd', (input) => handleTodoAdd(input))
    orca.panels.handle('inbox.todoToggle', async ({ todoId, done }) => {
      const ts = nowFn()
      const cleanId = todoId.startsWith('todo:') ? todoId.slice('todo:'.length) : todoId
      const next: PersistedState = {
        ...persisted,
        customTodos: persisted.customTodos.map((t) =>
          t.id === cleanId ? { ...t, done, doneAt: done ? ts : null, updatedAt: ts } : t
        )
      }
      await savePersisted(next)
      return await recomputeFromCache(null)
    })
    orca.panels.handle('inbox.todoDelete', ({ todoId }) => handleTodoDelete(todoId))
    orca.panels.handle('inbox.setPinSidebar', ({ pinned }) => handleSetPinSidebar(pinned))
    orca.panels.handle('inbox.openWebWindow', () => handleOpenWebWindow())

    // Commands
    orca.commands.register('attentionInbox.open', async () => {
      try {
        await openSidebarFn()
      } catch {
        await orca.host.call('commands.run', { action: 'sidebar.right.toggle' }).catch(() => {})
      }
      void syncAll()
      return '已打开专注收件箱'
    })

    orca.commands.register('attentionInbox.openWindow', async () => {
      const res = await handleOpenWebWindow()
      return res.ok ? `已在独立窗口打开：${res.url}` : res.message || '打开失败'
    })

    orca.commands.register('attentionInbox.refresh', async () => {
      const snap = await syncAll()
      return `已刷新：待拍板 ${snap.counts.decision} · 待验收 ${snap.counts.review} · 待办 ${snap.counts.todo}`
    })

    // Live Orca events
    orca.events.on('agent.status.changed', () => scheduleSync(400))
    orca.events.on('workspace.created', () => scheduleSync(600))
    orca.events.on('workspace.removed', () => scheduleSync(600))
    orca.events.on('workspace.changed', (payload) => {
      const nextWsId = payload.context?.workspaceId ?? null
      const switched = nextWsId !== null && nextWsId !== lastWorkspaceId
      lastWorkspaceId = nextWsId

      // Auto-pin: keep right sidebar on Attention Inbox whenever switching workspace/session
      if (switched && settings.pinSidebar && !deps.disableBackgroundTimers) {
        const nowTs = nowFn()
        if (nowTs - lastPinOpenAt > 450) {
          if (pinTimer) clearTimeout(pinTimer)
          pinTimer = setTimeout(() => {
            pinTimer = null
            lastPinOpenAt = nowFn()
            void openSidebarFn().catch(() => {})
          }, 180)
        }
      }
      scheduleSync(500)
    })

    orca.settings.onDidChange(() => {
      void readSettings(orca).then((next) => {
        settings = next
        restartPollTimer()
        void syncAll()
      })
    })

    if (persisted.initializedAt === null) {
      persisted = createEmptyPersistedState()
    }
    await ensureWebServer()
    void syncAll()
    restartPollTimer()
  }
}

export default createWorkerActivator()

export async function deactivate(): Promise<void> {
  if (pollTimer) {
    clearInterval(pollTimer)
    pollTimer = null
  }
  if (debounceTimer) {
    clearTimeout(debounceTimer)
    debounceTimer = null
  }
  if (pinTimer) {
    clearTimeout(pinTimer)
    pinTimer = null
  }
  if (activeWebServer) {
    const srv = activeWebServer
    activeWebServer = null
    await srv.close()
  }
}
