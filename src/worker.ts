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
import type {
  ActiveWorkspaceContext,
  CustomTodo,
  InboxItem,
  InboxSnapshot,
  PersistedState,
  PluginSettings,
  RawDiscoveryBundle
} from './types'

const STORAGE_KEY = 'attentionInbox.state.v1'

let pollTimer: ReturnType<typeof setInterval> | null = null
let debounceTimer: ReturnType<typeof setTimeout> | null = null

export interface WorkerDeps {
  discover?: (includePairedEnvironments: boolean) => Promise<RawDiscoveryBundle>
  readSession?: (sessionId: string, env?: string) => Promise<string>
  readBotItem?: (uid: string, env?: string) => Promise<string>
  sendChat?: (sessionId: string, text: string, env?: string) => Promise<{ ok: boolean; error?: string }>
  openBotChat?: (botName: string, chatId: string, env?: string) => Promise<{ ok: boolean; error?: string }>
  openSidebar?: () => Promise<void>
  now?: () => number
  disableBackgroundTimers?: boolean
}

async function readSettings(orca: OrcaWorkerApi): Promise<PluginSettings> {
  try {
    const raw = await orca.settings.get()
    return {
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
      escalationMinutes: settings.escalationMinutes
    }
    let inFlightSync: Promise<InboxSnapshot> | null = null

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
    }

    async function recomputeFromCache(lastError: string | null = null): Promise<InboxSnapshot> {
      const focused = await readFocusedWorkspace(orca, lastRaw)
      const res = reconcileInbox({
        raw: lastRaw,
        prevPersisted: persisted,
        settings,
        focusedWorkspace: focused,
        now: nowFn(),
        lastError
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

    // Panel RPC handlers
    orca.panels.handle('inbox.snapshot', async (input) => {
      if (input?.refresh || lastSnapshot.updatedAt === 0) {
        return await syncAll()
      }
      return lastSnapshot
    })

    async function resolveDesktopWorkspaceId(item: InboxItem): Promise<string | null> {
      if (!item.environmentSelector) return item.workspaceId
      try {
        const res = await orca.host.call('workspace.list')
        const runtimePrefix = `runtime:${item.environmentSelector}`
        const candidates = res.workspaces.filter((w) => w.hostId === runtimePrefix)
        const exact =
          candidates.find((w) => item.workspaceId && w.id === item.workspaceId) ??
          candidates.find(
            (w) =>
              item.botName &&
              w.name.toLowerCase() === item.botName.toLowerCase()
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

    orca.panels.handle('inbox.open', async ({ itemId }) => {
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
    })

    orca.panels.handle('inbox.readFull', async ({ itemId }) => {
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
        item.lastSaid ? `**最新回复**：${item.lastSaid}` : '（暂无完整记录）'
      ]
        .filter(Boolean)
        .join('\n\n')
      return { content: fallback, source: 'summary' }
    })

    orca.panels.handle('inbox.reply', async ({ itemId, text }) => {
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

      // Immediately mark as acknowledged using current activity timestamp so a fast new reply still enters review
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
    })

    orca.panels.handle('inbox.decide', async ({ itemId, answers, comment }) => {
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
    })

    orca.panels.handle('inbox.setState', async (input) => {
      const item = findItem(input.itemId)
      const next = applyUserAction(persisted, item, input, nowFn())
      await savePersisted(next)
      return await recomputeFromCache(null)
    })

    orca.panels.handle('inbox.setNote', async ({ itemId, note }) => {
      const next = applyItemNote(persisted, itemId, note.trim(), nowFn())
      await savePersisted(next)
      return await recomputeFromCache(null)
    })

    orca.panels.handle('inbox.todoAdd', async (input) => {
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
    })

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

    orca.panels.handle('inbox.todoDelete', async ({ todoId }) => {
      const cleanId = todoId.startsWith('todo:') ? todoId.slice('todo:'.length) : todoId
      const next: PersistedState = {
        ...persisted,
        customTodos: persisted.customTodos.filter((t) => t.id !== cleanId)
      }
      await savePersisted(next)
      return await recomputeFromCache(null)
    })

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

    orca.commands.register('attentionInbox.refresh', async () => {
      const snap = await syncAll()
      return `已刷新：待拍板 ${snap.counts.decision} · 待验收 ${snap.counts.review} · 待办 ${snap.counts.todo}`
    })

    // Live Orca events trigger quick debounced refresh
    orca.events.on('agent.status.changed', () => scheduleSync(400))
    orca.events.on('workspace.created', () => scheduleSync(600))
    orca.events.on('workspace.removed', () => scheduleSync(600))
    orca.events.on('workspace.changed', () => scheduleSync(500))

    orca.settings.onDidChange(() => {
      void readSettings(orca).then((next) => {
        settings = next
        restartPollTimer()
        void syncAll()
      })
    })

    // Initial sync + polling
    if (persisted.initializedAt === null) {
      persisted = createEmptyPersistedState()
    }
    void syncAll()
    restartPollTimer()
  }
}

export default createWorkerActivator()

export function deactivate(): void {
  if (pollTimer) {
    clearInterval(pollTimer)
    pollTimer = null
  }
  if (debounceTimer) {
    clearTimeout(debounceTimer)
    debounceTimer = null
  }
}
