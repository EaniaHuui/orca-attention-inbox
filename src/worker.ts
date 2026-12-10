import type { OrcaWorkerApi } from 'orca/worker'
import type { JsonValue } from 'orca/host'
import { randomUUID } from 'node:crypto'
import {
  activateRemoteWorktree,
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
import type { DecisionAnswerInput } from './protocol'

const STORAGE_KEY = 'attentionInbox.state.v1'

let pollTimer: ReturnType<typeof setInterval> | null = null
let pinWatchTimer: ReturnType<typeof setInterval> | null = null
let debounceTimer: ReturnType<typeof setTimeout> | null = null
let pinTimer: ReturnType<typeof setTimeout> | null = null

export interface WorkerDeps {
  discover?: (includePairedEnvironments: boolean) => Promise<RawDiscoveryBundle>
  readSession?: (sessionId: string, env?: string) => Promise<string>
  readBotItem?: (uid: string, env?: string) => Promise<string>
  sendChat?: (sessionId: string, text: string, env?: string) => Promise<{ ok: boolean; error?: string }>
  openBotChat?: (
    botName: string,
    chatId: string,
    env?: string
  ) => Promise<{ ok: boolean; result?: { focused?: boolean }; error?: string }>
  activateWorktree?: (selector: string, env?: string) => Promise<{ ok: boolean; error?: string }>
  openSidebar?: () => Promise<{ ok: boolean; error?: string } | void>
  now?: () => number
  disableBackgroundTimers?: boolean
}

async function readSettings(orca: OrcaWorkerApi): Promise<PluginSettings> {
  try {
    const raw = await orca.settings.get()
    return {
      pinSidebar:
        typeof raw.pinSidebar === 'boolean' ? raw.pinSidebar : DEFAULT_SETTINGS.pinSidebar,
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
    const matched = raw?.workspaces.find(
      (w) =>
        w.workspaceId === ctx.workspaceId ||
        (w.identityKey && `identity:${w.identityKey}` === ctx.workspaceId)
    )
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
  const activateWorktreeFn = deps.activateWorktree ?? activateRemoteWorktree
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
      escalationMinutes: settings.escalationMinutes,
      pinSidebar: settings.pinSidebar
    }
    let inFlightSync: Promise<InboxSnapshot> | null = null
    let lastContextSig: string | null = null
    let lastPinOpenAt = 0

    function contextSignature(
      ctx: { workspaceId?: string; displayName?: string; branch?: string } | null | undefined
    ): string | null {
      if (!ctx) return null
      const sig = `${ctx.workspaceId ?? ''}|${ctx.displayName ?? ''}|${ctx.branch ?? ''}`
      return sig === '||' ? null : sig
    }

    function triggerPinFollow(delayMs = 140): void {
      if (!settings.pinSidebar) return
      const nowTs = nowFn()
      if (nowTs - lastPinOpenAt < 350) return
      if (pinTimer) clearTimeout(pinTimer)
      const run = () => {
        pinTimer = null
        lastPinOpenAt = nowFn()
        void Promise.resolve(openSidebarFn())
          .then((res) => {
            if (res && typeof res === 'object' && 'ok' in res && !res.ok && res.error) {
              orca.log(`pin openSidebar failed: ${res.error}`)
            }
          })
          .catch((err) => {
            orca.log(`pin openSidebar error: ${err instanceof Error ? err.message : String(err)}`)
          })
      }
      if (delayMs <= 0 || deps.disableBackgroundTimers) {
        run()
      } else {
        pinTimer = setTimeout(run, delayMs)
      }
    }

    function handleObservedContext(
      ctx: { workspaceId?: string; displayName?: string; branch?: string } | null | undefined
    ): boolean {
      const nextSig = contextSignature(ctx)
      if (!nextSig) return false
      if (lastContextSig === null) {
        lastContextSig = nextSig
        return false
      }
      if (nextSig !== lastContextSig) {
        lastContextSig = nextSig
        triggerPinFollow(140)
        return true
      }
      return false
    }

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

      if (pinWatchTimer) {
        clearInterval(pinWatchTimer)
        pinWatchTimer = null
      }
      if (settings.pinSidebar) {
        pinWatchTimer = setInterval(() => {
          if (!settings.pinSidebar) return
          void orca.host
            .call('workspace.readContext')
            .then((ctx) => {
              if (handleObservedContext(ctx)) {
                scheduleSync(600)
              }
            })
            .catch(() => {})
        }, 650)
      }
    }

    function findItem(itemId: string): InboxItem | undefined {
      return lastSnapshot.items.find((it) => it.id === itemId)
    }

    function normPath(p: string | null | undefined): string {
      return (p || '').trim().replace(/[\\/]+$/, '').toLowerCase()
    }

    function normBranch(b: string | null | undefined): string {
      return (b || '').trim().replace(/^refs\/heads\//, '').toLowerCase()
    }

    function identityUuidSuffix(key: string | null | undefined): string | null {
      if (!key) return null
      const clean = key.replace(/^identity:/, '')
      const parts = clean.split(':')
      if (parts.length >= 3) {
        const tail = parts[parts.length - 1]?.trim()
        if (tail && tail.length >= 8) return tail
      }
      return null
    }

    /**
     * Resolves an item to the exact `id` returned by Orca's `workspace.list`
     * (e.g. `identity:wt2:...` or `folder:...`), matching across local, SSH and
     * paired remote (`runtime:...`) hosts so `workspace.open` always targets the right machine.
     */
    async function resolveListedWorkspaceId(item: InboxItem): Promise<{
      id: string | null
      listedCount: number
      matchedHostPool: number
      listFailed: boolean
    }> {
      const fallback = item.workspaceIdentityKey
        ? `identity:${item.workspaceIdentityKey}`
        : item.workspaceId
      try {
        const res = await orca.host.call('workspace.list')
        const all = res.workspaces
        const isRemoteEnv = Boolean(item.environmentSelector)
        const isSsh = !isRemoteEnv && item.hostId.startsWith('ssh:')

        let pools: Array<typeof all>
        if (isRemoteEnv) {
          const exactRuntimeIds = new Set<string>()
          if (item.remoteRuntimeId) exactRuntimeIds.add(`runtime:${item.remoteRuntimeId}`)
          if (item.environmentSelector) exactRuntimeIds.add(`runtime:${item.environmentSelector}`)
          const exactPool = all.filter((w) => w.hostId !== null && exactRuntimeIds.has(w.hostId))
          const anyRuntimePool = all.filter((w) => w.hostId !== null && w.hostId.startsWith('runtime:'))
          pools = [exactPool, anyRuntimePool].filter((p) => p.length > 0)
        } else if (isSsh) {
          const sshPool = all.filter((w) => w.hostId === item.hostId)
          pools = sshPool.length > 0 ? [sshPool] : []
        } else {
          const localPool = all.filter((w) => w.hostId === null || w.hostId === 'local')
          pools = localPool.length > 0 ? [localPool, all] : [all]
        }

        const targetPath = normPath(item.workspacePath)
        const targetIdSuffix = identityUuidSuffix(item.workspaceIdentityKey)
        const targetBot = item.botName?.trim().toLowerCase() || ''
        const targetProject = item.project.replace(/^Bot\s*·\s*/i, '').trim().toLowerCase()
        const targetWorktree = (item.worktreeName || targetProject).trim().toLowerCase()
        const targetBranch = normBranch(item.branch)

        for (const pool of pools) {
          if (item.workspaceIdentityKey) {
            const exactId = `identity:${item.workspaceIdentityKey.replace(/^identity:/, '')}`
            const byIdentity = pool.find((w) => w.id === exactId)
            if (byIdentity) return { id: byIdentity.id, listedCount: all.length, matchedHostPool: pool.length, listFailed: false }
          }
          if (targetIdSuffix) {
            const bySuffix = pool.find((w) => w.id.endsWith(`:${targetIdSuffix}`))
            if (bySuffix) return { id: bySuffix.id, listedCount: all.length, matchedHostPool: pool.length, listFailed: false }
          }
          if (item.workspaceId) {
            const byId = pool.find((w) => w.id === item.workspaceId)
            if (byId) return { id: byId.id, listedCount: all.length, matchedHostPool: pool.length, listFailed: false }
          }
          if (targetPath) {
            const byPath = pool.find((w) => normPath(w.path) === targetPath)
            if (byPath) return { id: byPath.id, listedCount: all.length, matchedHostPool: pool.length, listFailed: false }
          }
          if (targetBot) {
            const byBotFolder = pool.find(
              (w) => w.kind === 'folder' && w.name.trim().toLowerCase() === targetBot
            )
            if (byBotFolder) return { id: byBotFolder.id, listedCount: all.length, matchedHostPool: pool.length, listFailed: false }
            const byBotAny = pool.find(
              (w) =>
                w.name.trim().toLowerCase() === targetBot ||
                normPath(w.path).endsWith(`/bots/${targetBot}`)
            )
            if (byBotAny) return { id: byBotAny.id, listedCount: all.length, matchedHostPool: pool.length, listFailed: false }
          }
          if (targetWorktree) {
            // Folder workspaces have w.project === null in Orca's workspace.list!
            const byFolder = pool.find(
              (w) => w.kind === 'folder' && w.name.trim().toLowerCase() === targetWorktree
            )
            if (byFolder) return { id: byFolder.id, listedCount: all.length, matchedHostPool: pool.length, listFailed: false }

            const byWorktree = pool.find(
              (w) =>
                w.name.trim().toLowerCase() === targetWorktree &&
                (!targetProject || !w.project || w.project.trim().toLowerCase() === targetProject)
            )
            if (byWorktree) return { id: byWorktree.id, listedCount: all.length, matchedHostPool: pool.length, listFailed: false }
          }
          if (targetBranch) {
            const byBranch = pool.find(
              (w) =>
                normBranch(w.branch) === targetBranch &&
                (!targetProject || !w.project || w.project.trim().toLowerCase() === targetProject)
            )
            if (byBranch) return { id: byBranch.id, listedCount: all.length, matchedHostPool: pool.length, listFailed: false }
          }
        }

        // If workspace.list succeeded with entries and we found no match, do NOT return a stale cross-host ID
        return {
          id: all.length === 0 ? fallback : null,
          listedCount: all.length,
          matchedHostPool: pools[0]?.length ?? 0,
          listFailed: false
        }
      } catch {
        return { id: fallback, listedCount: 0, matchedHostPool: 0, listFailed: true }
      }
    }

    async function finishOpenSuccess(
      item: InboxItem,
      message?: string
    ): Promise<{ ok: true; message?: string; snapshot?: InboxSnapshot }> {
      // Keep right sidebar pinned on Attention Inbox after jumping to the target workspace
      if (settings.pinSidebar) {
        triggerPinFollow(120)
      }
      // Default behavior: opening a normal `review` item counts as accepted/reviewed.
      // Items locked with `strictReview` stay in `review` until explicitly accepted.
      if (item.bucket === 'review' && !item.strictReview) {
        const next = applyUserAction(
          persisted,
          item,
          { itemId: item.id, action: 'archive' },
          nowFn()
        )
        await savePersisted(next)
        const snap = await recomputeFromCache(null)
        return { ok: true, ...(message ? { message } : {}), snapshot: snap }
      }
      return message ? { ok: true, message } : { ok: true }
    }

    async function handleOpenItem(
      itemId: string
    ): Promise<{ ok: boolean; message?: string; snapshot?: InboxSnapshot }> {
      const item = findItem(itemId)
      if (!item) return { ok: false, message: '未找到该条记录，可能已被清理' }
      const errors: string[] = []
      const beforeCtx = await orca.host.call('workspace.readContext').catch(() => null)

      // 1) Try focusing exact terminal pane if it's a live local terminal agent
      if (item.terminalId && !item.environmentSelector) {
        try {
          const focusRes = await orca.host.call('terminal.focus', { terminalId: item.terminalId })
          if (focusRes.focused) return await finishOpenSuccess(item)
        } catch (err) {
          errors.push(`terminal.focus: ${err instanceof Error ? err.message : String(err)}`)
        }
      }

      // 2) For local Bot chats, `bot chats open --focus` opens the Bot home AND focuses the exact chat tab
      if (item.botName && item.botChatId && !item.environmentSelector) {
        const chatRes = await openBotChatFn(item.botName, item.botChatId)
        if (chatRes.ok && chatRes.result?.focused !== false) {
          return await finishOpenSuccess(item)
        }
        if (chatRes.error) errors.push(`bot chats open: ${chatRes.error}`)
      }

      // 3) Open the owning workspace via Orca's live `workspace.list` id
      const resolved = await resolveListedWorkspaceId(item)
      let workspaceOpened = false
      if (resolved.id) {
        try {
          await orca.host.call('workspace.open', { workspaceId: resolved.id })
          workspaceOpened = true
        } catch (err) {
          errors.push(`workspace.open(${resolved.id}): ${err instanceof Error ? err.message : String(err)}`)
        }
      }

      if (workspaceOpened) {
        const alreadyInWorkspace =
          beforeCtx?.workspaceId &&
          resolved.id &&
          beforeCtx.workspaceId === resolved.id
        const hint =
          alreadyInWorkspace && item.sessionKind === 'chat' && !item.botName
            ? `已在当前工作区，请点击顶部「${item.title.slice(0, 18)}${item.title.length > 18 ? '…' : ''}」标签页`
            : undefined
        return await finishOpenSuccess(item, hint)
      }

      // 4) Local-only Git worktree fallback via CLI `worktree activate`
      // (Never call remote `--environment` worktree activate as a fake local jump: it moves the remote host, not this window.)
      if (!item.environmentSelector && item.workspaceId && !item.workspaceId.startsWith('folder:')) {
        const selector = item.workspaceIdentityKey
          ? `identity:${item.workspaceIdentityKey}`
          : `id:${item.workspaceId}`
        const actRes = await activateWorktreeFn(selector)
        if (actRes.ok) return await finishOpenSuccess(item)
        if (actRes.error) errors.push(`worktree activate: ${actRes.error}`)
      }

      const diag = `host=${item.hostId} env=${item.environmentSelector ?? '-'} rt=${item.remoteRuntimeId ?? '-'} ws=${item.workspaceId ?? '-'} path=${item.workspacePath ?? '-'} listed=${resolved.listedCount} hostPool=${resolved.matchedHostPool}`
      orca.log(`inbox.open failed for ${itemId}: ${errors.join('; ')} | ${diag}`)

      if (item.environmentSelector && !resolved.id) {
        return {
          ok: false,
          message: `远程主机「${item.hostName}」上的该工作区未在当前窗口列表匹配到，请从左侧栏打开或点 ⌄ 原地查看/回复`
        }
      }
      const detail = errors.length > 0 ? errors.join('；') : '未在当前窗口匹配到该工作区'
      return { ok: false, message: `无法跳转：${detail}` }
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
      action: 'archive' | 'review' | 'todo' | 'snooze' | 'unsnooze' | 'lock' | 'unlock'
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
      restartPollTimer()
      return await recomputeFromCache(null)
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

    // Live Orca events
    orca.events.on('agent.status.changed', () => scheduleSync(400))
    orca.events.on('workspace.created', () => scheduleSync(600))
    orca.events.on('workspace.removed', () => scheduleSync(600))
    orca.events.on('workspace.changed', (payload) => {
      handleObservedContext(payload.context)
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
  if (pinWatchTimer) {
    clearInterval(pinWatchTimer)
    pinWatchTimer = null
  }
  if (debounceTimer) {
    clearTimeout(debounceTimer)
    debounceTimer = null
  }
  if (pinTimer) {
    clearTimeout(pinTimer)
    pinTimer = null
  }
}
