import type {
  ActiveWorkspaceContext,
  AgentRunState,
  CustomTodo,
  InboxBucket,
  InboxCounts,
  InboxItem,
  InboxSnapshot,
  ItemOverlayRecord,
  PersistedState,
  PluginSettings,
  RawDiscoveryBundle,
  SubagentSummary
} from './types'

export const DEFAULT_SETTINGS: PluginSettings = {
  pinSidebar: true,
  pollIntervalSec: 20,
  escalationMinutes: 30,
  notifyOnDecision: true,
  notifyOnEscalation: true,
  notifyOnReminderDue: true,
  notifyOnReview: false,
  includePairedEnvironments: true,
  ignoredProjects: ''
}

export function createEmptyPersistedState(): PersistedState {
  return {
    version: 1,
    initializedAt: null,
    overlays: {},
    customTodos: [],
    notifiedKeys: {}
  }
}

export function normalizePersistedState(raw: unknown): PersistedState {
  if (!raw || typeof raw !== 'object') return createEmptyPersistedState()
  const r = raw as Partial<PersistedState>
  return {
    version: 1,
    initializedAt: typeof r.initializedAt === 'number' ? r.initializedAt : null,
    overlays: r.overlays && typeof r.overlays === 'object' ? { ...r.overlays } : {},
    customTodos: Array.isArray(r.customTodos) ? r.customTodos.slice() : [],
    notifiedKeys: r.notifiedKeys && typeof r.notifiedKeys === 'object' ? { ...r.notifiedKeys } : {}
  }
}

export interface NotificationTrigger {
  dedupeKey: string
  title: string
  body: string
  kind: 'decision' | 'escalation' | 'reminder' | 'review'
}

export interface ReconcileResult {
  snapshot: InboxSnapshot
  persisted: PersistedState
  persistedChanged: boolean
  notifications: NotificationTrigger[]
}

const COLD_START_RECENT_WINDOW_MS = 24 * 60 * 60 * 1000
const ACTIVITY_EPSILON_MS = 1000

function parseIgnoredSet(raw: string): Set<string> {
  return new Set(
    raw
      .split(',')
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean)
  )
}

function isIgnored(ignored: Set<string>, ...names: Array<string | null | undefined>): boolean {
  if (ignored.size === 0) return false
  return names.some((n) => typeof n === 'string' && ignored.has(n.trim().toLowerCase()))
}

function isDecisionRawState(state: AgentRunState): boolean {
  return state === 'blocked' || state === 'waiting'
}

function bucketRank(bucket: InboxBucket): number {
  switch (bucket) {
    case 'decision':
      return 0
    case 'review':
      return 1
    case 'todo':
      return 2
    case 'working':
      return 3
    case 'archived':
      return 4
  }
}

function sortItems(items: InboxItem[]): InboxItem[] {
  return items.slice().sort((a, b) => {
    const br = bucketRank(a.bucket) - bucketRank(b.bucket)
    if (br !== 0) return br

    if (a.bucket === 'decision') {
      // Escalated first, then longest waiting first
      if (a.escalated !== b.escalated) return a.escalated ? -1 : 1
      return a.enteredBucketAt - b.enteredBucketAt
    }

    if (a.bucket === 'todo') {
      // Due reminders first, then items with reminder soonest, then newest
      if (a.reminderDue !== b.reminderDue) return a.reminderDue ? -1 : 1
      if (a.snoozedUntil && b.snoozedUntil) return a.snoozedUntil - b.snoozedUntil
      if (a.snoozedUntil && !b.snoozedUntil) return -1
      if (!a.snoozedUntil && b.snoozedUntil) return 1
      return b.lastActivityAt - a.lastActivityAt
    }

    // review / working / archived: newest activity first
    return b.lastActivityAt - a.lastActivityAt
  })
}

export function computeCounts(items: readonly InboxItem[]): InboxCounts {
  const counts: InboxCounts = {
    decision: 0,
    review: 0,
    todo: 0,
    working: 0,
    archived: 0,
    escalated: 0,
    due: 0
  }
  for (const item of items) {
    counts[item.bucket] += 1
    if (item.bucket === 'decision' && item.escalated) counts.escalated += 1
    if (item.reminderDue) counts.due += 1
  }
  return counts
}

export function formatStatusBar(counts: InboxCounts): {
  text: string
  tone: 'neutral' | 'accent' | 'success' | 'warning' | 'danger'
  tooltip: string
} {
  const parts: string[] = []
  if (counts.decision > 0) parts.push(`拍板 ${counts.decision}`)
  if (counts.review > 0) parts.push(`待验 ${counts.review}`)
  if (counts.todo > 0) parts.push(`待办 ${counts.todo}`)

  let text = parts.join(' · ')
  if (!text) {
    text = counts.working > 0 ? `运行中 ${counts.working}` : '已清空'
  }

  let tone: 'neutral' | 'accent' | 'success' | 'warning' | 'danger' = 'neutral'
  if (counts.escalated > 0 || counts.due > 0) {
    tone = 'danger'
  } else if (counts.decision > 0) {
    tone = 'warning'
  } else if (counts.review > 0 || counts.todo > 0) {
    tone = 'accent'
  } else if (counts.working === 0) {
    tone = 'success'
  }

  const tooltip = [
    '专注收件箱（点击打开面板）',
    `待拍板: ${counts.decision}${counts.escalated > 0 ? `（超时 ${counts.escalated}）` : ''}`,
    `待验收: ${counts.review}`,
    `我的待办: ${counts.todo}${counts.due > 0 ? `（到点 ${counts.due}）` : ''}`,
    `进行中: ${counts.working}`
  ].join('\n')

  return { text, tone, tooltip }
}

export function reconcileInbox(params: {
  raw: RawDiscoveryBundle
  prevPersisted: PersistedState
  settings: PluginSettings
  focusedWorkspace: ActiveWorkspaceContext | null
  now: number
  lastError?: string | null
}): ReconcileResult {
  const { raw, settings, focusedWorkspace, now } = params
  const persisted: PersistedState = {
    version: 1,
    initializedAt: params.prevPersisted.initializedAt,
    overlays: { ...params.prevPersisted.overlays },
    customTodos: params.prevPersisted.customTodos.slice(),
    notifiedKeys: { ...params.prevPersisted.notifiedKeys }
  }

  const isColdStart = persisted.initializedAt === null
  let persistedChanged = false
  if (isColdStart) {
    persisted.initializedAt = now
    persistedChanged = true
  }

  const ignored = parseIgnoredSet(settings.ignoredProjects)
  const escalationMs = Math.max(1, settings.escalationMinutes) * 60 * 1000
  const offlineHostIds = new Set(raw.hosts.filter((h) => h.status === 'offline').map((h) => h.id))
  const notifications: NotificationTrigger[] = []

  const maybeNotify = (trigger: NotificationTrigger) => {
    if (persisted.notifiedKeys[trigger.dedupeKey]) return
    persisted.notifiedKeys[trigger.dedupeKey] = now
    persistedChanged = true
    notifications.push(trigger)
  }

  // Build candidate entries from workspaces + botChats + botDecisions
  interface Candidate {
    id: string
    sourceKind: InboxItem['sourceKind']
    hostId: string
    hostName: string
    environmentSelector?: string
    remoteRuntimeId?: string | null
    project: string
    worktreeName: string | null
    branch: string | null
    workspaceId: string | null
    workspaceIdentityKey?: string | null
    workspacePath?: string | null
    botName: string | null
    botChatId: string | null
    botItemUid: string | null
    botItemNumber: number | null
    orcaSessionId: string | null
    paneKey: string | null
    terminalId: string | null
    sessionKind: InboxItem['sessionKind']
    agentType: string | null
    title: string
    lastAsked: string
    lastSaid: string
    rawState: AgentRunState
    unreadInOrca: boolean
    lastActivityAt: number
    stateStartedAt: number
    decisionEventId?: string | null
    decisionContext?: string | null
    decisionQuestions?: InboxItem['decisionQuestions']
    subagents: SubagentSummary[]
    activeSubagentCount: number
    isBubbledSubagent?: boolean
    rawSnoozedUntil?: number | null
  }

  const candidates: Candidate[] = []

  // Index bot chats by (hostId, botName, chatId) so botHome workspace agents merge cleanly
  const botChatMap = new Map<string, RawDiscoveryBundle['botChats'][number]>()
  const botHomeWorkspaceByBot = new Map<
    string,
    { workspaceId: string; identityKey?: string | null; path?: string | null }
  >()
  for (const ws of raw.workspaces) {
    if (ws.botHome && ws.botName) {
      botHomeWorkspaceByBot.set(`${ws.hostId}::${ws.botName.toLowerCase()}`, {
        workspaceId: ws.workspaceId,
        identityKey: ws.identityKey ?? null,
        path: ws.path ?? null
      })
    }
  }
  for (const bc of raw.botChats) {
    botChatMap.set(`${bc.hostId}::${bc.botName.toLowerCase()}::${bc.chatId}`, bc)
  }
  const mergedBotChatKeys = new Set<string>()

  // 1) Process workspaces & their agents (with smart subagent collapsing)
  for (const ws of raw.workspaces) {
    if (isIgnored(ignored, ws.repo, ws.displayName, ws.botName)) continue

    // Map paneKeys in this workspace to identify parent -> child relationships
    const paneKeySet = new Set(ws.agents.map((a) => a.paneKey))
    const childrenByParent = new Map<string, typeof ws.agents>()
    const topAgents: typeof ws.agents = []

    for (const ag of ws.agents) {
      if (ag.parentPaneKey && paneKeySet.has(ag.parentPaneKey)) {
        const list = childrenByParent.get(ag.parentPaneKey) ?? []
        list.push(ag)
        childrenByParent.set(ag.parentPaneKey, list)
      } else {
        topAgents.push(ag)
      }
    }

    for (const ag of topAgents) {
      const children = childrenByParent.get(ag.paneKey) ?? []
      const subagents: SubagentSummary[] = children.map((c) => ({
        id: c.orcaSessionId || c.paneKey,
        title: c.title,
        agentType: c.agentType,
        state: c.state
      }))
      const activeSubagentCount = children.filter((c) => c.state === 'working').length

      // Check if this agent corresponds to a Bot chat
      const botKey =
        ws.botName && ag.orcaSessionId
          ? `${ws.hostId}::${ws.botName.toLowerCase()}::${ag.orcaSessionId}`
          : null
      const matchedBotChat = botKey ? botChatMap.get(botKey) : undefined
      if (botKey && matchedBotChat) mergedBotChatKeys.add(botKey)

      // If parent still has active subagents running, treat parent as working until they finish
      let effectiveState: AgentRunState = ag.state
      if (effectiveState === 'done' && activeSubagentCount > 0) {
        effectiveState = 'working'
      }

      const isBot = Boolean(ws.botName)
      const stableId = isBot
        ? `bot-chat:${ws.hostId}:${ws.botName}:${ag.orcaSessionId || ag.paneKey}`
        : `ws-agent:${ws.hostId}:${ag.orcaSessionId || ag.paneKey}`

      candidates.push({
        id: stableId,
        sourceKind: isBot ? 'bot-chat' : 'workspace-agent',
        hostId: ws.hostId,
        hostName: ws.hostName,
        environmentSelector: ws.environmentSelector,
        remoteRuntimeId: ws.remoteRuntimeId ?? null,
        project: isBot ? `Bot · ${ws.botName}` : ws.repo,
        worktreeName: isBot ? null : ws.displayName,
        branch: ws.branch,
        workspaceId: ws.workspaceId,
        workspaceIdentityKey: ws.identityKey ?? null,
        workspacePath: ws.path ?? null,
        botName: ws.botName,
        botChatId: isBot ? matchedBotChat?.chatId || ag.orcaSessionId : null,
        botItemUid: null,
        botItemNumber: null,
        orcaSessionId: ag.orcaSessionId,
        paneKey: ag.paneKey,
        terminalId: ag.terminalId,
        sessionKind: ag.sessionKind,
        agentType: ag.agentType,
        title: matchedBotChat?.title || ag.title,
        lastAsked: matchedBotChat?.lastAsked || ag.prompt,
        lastSaid: ag.lastAssistantMessage || matchedBotChat?.lastSaid || '',
        rawState: effectiveState,
        unreadInOrca: ws.unread,
        lastActivityAt: Math.max(ag.updatedAt, matchedBotChat?.lastActivityAt ?? 0),
        stateStartedAt: ag.stateStartedAt,
        subagents,
        activeSubagentCount
      })

      // Any child worker that is blocked/waiting MUST bubble up into Decision!
      for (const child of children) {
        if (!isDecisionRawState(child.state)) continue
        candidates.push({
          id: `subagent:${ws.hostId}:${child.orcaSessionId || child.paneKey}`,
          sourceKind: isBot ? 'bot-chat' : 'workspace-agent',
          hostId: ws.hostId,
          hostName: ws.hostName,
          environmentSelector: ws.environmentSelector,
          remoteRuntimeId: ws.remoteRuntimeId ?? null,
          project: isBot ? `Bot · ${ws.botName}` : ws.repo,
          worktreeName: isBot ? null : ws.displayName,
          branch: ws.branch,
          workspaceId: ws.workspaceId,
          workspaceIdentityKey: ws.identityKey ?? null,
          workspacePath: ws.path ?? null,
          botName: ws.botName,
          botChatId: isBot ? child.orcaSessionId : null,
          botItemUid: null,
          botItemNumber: null,
          orcaSessionId: child.orcaSessionId,
          paneKey: child.paneKey,
          terminalId: child.terminalId,
          sessionKind: child.sessionKind,
          agentType: child.agentType,
          title: `子任务：${child.title}`,
          lastAsked: child.prompt,
          lastSaid: child.lastAssistantMessage,
          rawState: child.state,
          unreadInOrca: true,
          lastActivityAt: child.updatedAt,
          stateStartedAt: child.stateStartedAt,
          subagents: [],
          activeSubagentCount: 0,
          isBubbledSubagent: true
        })
      }
    }
  }

  // 2) Add remaining open Bot chats not already merged from workspace agents
  for (const bc of raw.botChats) {
    if (bc.closed) continue
    if (isIgnored(ignored, bc.botName, `Bot · ${bc.botName}`)) continue
    const key = `${bc.hostId}::${bc.botName.toLowerCase()}::${bc.chatId}`
    if (mergedBotChatKeys.has(key)) continue

    const botWs = botHomeWorkspaceByBot.get(`${bc.hostId}::${bc.botName.toLowerCase()}`) ?? null
    candidates.push({
      id: `bot-chat:${bc.hostId}:${bc.botName}:${bc.chatId}`,
      sourceKind: 'bot-chat',
      hostId: bc.hostId,
      hostName: bc.hostName,
      environmentSelector: bc.environmentSelector,
      remoteRuntimeId: bc.remoteRuntimeId ?? null,
      project: `Bot · ${bc.botName}`,
      worktreeName: null,
      branch: null,
      workspaceId: botWs?.workspaceId ?? null,
      workspaceIdentityKey: botWs?.identityKey ?? null,
      workspacePath: botWs?.path ?? null,
      botName: bc.botName,
      botChatId: bc.chatId,
      botItemUid: null,
      botItemNumber: null,
      orcaSessionId: bc.chatId,
      paneKey: null,
      terminalId: null,
      sessionKind: 'chat',
      agentType: 'bot',
      title: bc.title,
      lastAsked: bc.lastAsked,
      lastSaid: bc.lastSaid,
      rawState: bc.lastSaid ? 'done' : 'idle',
      unreadInOrca: false,
      lastActivityAt: bc.lastActivityAt,
      stateStartedAt: bc.lastActivityAt,
      subagents: [],
      activeSubagentCount: 0
    })
  }

  // 3) Add Bot structured `needs_you` decision items
  for (const bd of raw.botDecisions) {
    if (isIgnored(ignored, bd.botName, `Bot · ${bd.botName}`)) continue
    const botWs = botHomeWorkspaceByBot.get(`${bd.hostId}::${bd.botName.toLowerCase()}`) ?? null
    candidates.push({
      id: `bot-decision:${bd.hostId}:${bd.uid}`,
      sourceKind: 'bot-decision',
      hostId: bd.hostId,
      hostName: bd.hostName,
      environmentSelector: bd.environmentSelector,
      remoteRuntimeId: bd.remoteRuntimeId ?? null,
      project: `Bot · ${bd.botName}`,
      worktreeName: null,
      branch: null,
      workspaceId: botWs?.workspaceId ?? null,
      workspaceIdentityKey: botWs?.identityKey ?? null,
      workspacePath: botWs?.path ?? null,
      botName: bd.botName,
      botChatId: bd.chatId || null,
      botItemUid: bd.uid,
      botItemNumber: bd.number,
      orcaSessionId: bd.chatId || null,
      paneKey: null,
      terminalId: null,
      sessionKind: 'bot-item',
      agentType: 'bot',
      title: `#${bd.number} ${bd.title}`,
      lastAsked: bd.chatTitle ? `对话：${bd.chatTitle}` : '',
      lastSaid: bd.questionText || bd.questionContext || '等待你审批/决策',
      rawState: 'blocked',
      unreadInOrca: true,
      lastActivityAt: bd.updatedAt,
      stateStartedAt: bd.updatedAt,
      decisionEventId: bd.eventId,
      decisionContext: bd.questionContext,
      decisionQuestions: bd.questions,
      subagents: [],
      activeSubagentCount: 0,
      rawSnoozedUntil: bd.snoozedUntil
    })
  }

  // 4) Reconcile each candidate against persisted anti-forgetting overlays
  const items: InboxItem[] = []

  for (const c of candidates) {
    const existing = persisted.overlays[c.id]
    let bucket: InboxBucket
    let enteredAt = existing?.enteredAt ?? (c.stateStartedAt || c.lastActivityAt || now)
    let snoozedUntil = existing?.snoozedUntil ?? c.rawSnoozedUntil ?? null
    const note = existing?.note ?? ''
    let strictReview = existing?.strictReview === true
    let reminderDue = false
    let escalated = false

    const effectiveSnoozeActive = snoozedUntil !== null && snoozedUntil > now
    const snoozeJustExpired =
      existing?.snoozedUntil !== null &&
      existing?.snoozedUntil !== undefined &&
      existing.snoozedUntil <= now

    if (snoozeJustExpired) {
      reminderDue = true
      snoozedUntil = null
      const wakeTarget = existing?.wakeBucket ?? (isDecisionRawState(c.rawState) ? 'decision' : 'review')
      persisted.overlays[c.id] = {
        mode: wakeTarget === 'decision' ? 'review' : wakeTarget,
        ackedActivityAt: existing?.ackedActivityAt ?? 0,
        enteredAt: now,
        snoozedUntil: null,
        note
      }
      persistedChanged = true
      if (settings.notifyOnReminderDue) {
        maybeNotify({
          dedupeKey: `snooze-due:${c.id}:${existing!.snoozedUntil}`,
          title: `⏰ 提醒到点：${c.project}`,
          body: `${c.title}${note ? ` — ${note}` : ''}`,
          kind: 'reminder'
        })
      }
    }

    if (effectiveSnoozeActive) {
      bucket = 'todo'
    } else if (isDecisionRawState(c.rawState)) {
      bucket = 'decision'
      if (!existing || existing.mode === 'archived') {
        enteredAt = c.stateStartedAt || now
        persisted.overlays[c.id] = {
          mode: 'review',
          ackedActivityAt: existing?.ackedActivityAt ?? 0,
          enteredAt,
          snoozedUntil: null,
          note
        }
        persistedChanged = true
      }
      if (now - enteredAt >= escalationMs) {
        escalated = true
        if (settings.notifyOnEscalation) {
          const escKey = `esc:${c.id}:${c.decisionEventId || enteredAt}`
          maybeNotify({
            dedupeKey: escKey,
            title: `⚠️ 待拍板已超 ${settings.escalationMinutes} 分钟`,
            body: `[${c.hostName}] ${c.project} · ${c.title}`,
            kind: 'escalation'
          })
        }
      }
      if (settings.notifyOnDecision && !isColdStart) {
        const decKey = `dec:${c.id}:${c.decisionEventId || c.stateStartedAt || c.lastActivityAt}`
        maybeNotify({
          dedupeKey: decKey,
          title: `🔴 待你拍板：${c.project}`,
          body: `${c.title}${c.lastSaid ? ` — ${c.lastSaid.slice(0, 100)}` : ''}`,
          kind: 'decision'
        })
      }
    } else if (c.rawState === 'working') {
      bucket = 'working'
      // Keep note & strictReview preference, clear archived/review watermark so next completion enters review
      if (existing && existing.mode !== 'todo') {
        persisted.overlays[c.id] = {
          mode: 'review',
          strictReview,
          lastUnreadInOrca: c.unreadInOrca,
          ackedActivityAt: Math.min(existing.ackedActivityAt, c.lastActivityAt),
          enteredAt: now,
          snoozedUntil: null,
          note
        }
        persistedChanged = true
      }
    } else {
      // done or idle
      if (!existing) {
        const recent =
          c.unreadInOrca ||
          (c.lastActivityAt > 0 && now - c.lastActivityAt <= COLD_START_RECENT_WINDOW_MS)
        if (isColdStart && !recent) {
          bucket = 'archived'
          persisted.overlays[c.id] = {
            mode: 'archived',
            strictReview: false,
            lastUnreadInOrca: c.unreadInOrca,
            ackedActivityAt: c.lastActivityAt || now,
            enteredAt: c.lastActivityAt || now,
            snoozedUntil: null,
            note: ''
          }
          persistedChanged = true
        } else if (c.rawState === 'idle' && !c.lastSaid) {
          bucket = 'archived'
          persisted.overlays[c.id] = {
            mode: 'archived',
            strictReview: false,
            lastUnreadInOrca: c.unreadInOrca,
            ackedActivityAt: c.lastActivityAt || now,
            enteredAt: c.lastActivityAt || now,
            snoozedUntil: null,
            note: ''
          }
          persistedChanged = true
        } else {
          bucket = 'review'
          enteredAt = c.lastActivityAt || now
          persisted.overlays[c.id] = {
            mode: 'review',
            strictReview: false,
            lastUnreadInOrca: c.unreadInOrca,
            ackedActivityAt: 0,
            enteredAt,
            snoozedUntil: null,
            note: ''
          }
          persistedChanged = true
          if (settings.notifyOnReview && !isColdStart) {
            maybeNotify({
              dedupeKey: `rev:${c.id}:${c.lastActivityAt}`,
              title: `🟡 待你验收：${c.project}`,
              body: `${c.title}${c.lastSaid ? ` — ${c.lastSaid.slice(0, 100)}` : ''}`,
              kind: 'review'
            })
          }
        }
      } else if (existing.mode === 'todo') {
        bucket = 'todo'
      } else if (existing.mode === 'archived') {
        // Re-enter review if a genuinely newer turn finished after user archived it
        if (c.lastActivityAt > existing.ackedActivityAt + ACTIVITY_EPSILON_MS) {
          bucket = 'review'
          enteredAt = c.lastActivityAt
          persisted.overlays[c.id] = {
            mode: 'review',
            strictReview,
            lastUnreadInOrca: c.unreadInOrca,
            ackedActivityAt: existing.ackedActivityAt,
            enteredAt,
            snoozedUntil: null,
            note
          }
          persistedChanged = true
          if (settings.notifyOnReview && !isColdStart) {
            maybeNotify({
              dedupeKey: `rev:${c.id}:${c.lastActivityAt}`,
              title: `🟡 新回复待验收：${c.project}`,
              body: `${c.title}${c.lastSaid ? ` — ${c.lastSaid.slice(0, 100)}` : ''}`,
              kind: 'review'
            })
          }
        } else {
          bucket = 'archived'
        }
      } else {
        // existing.mode === 'review':
        // Default mode: if Orca cleared unread (user opened the workspace), auto-archive!
        // Strict mode (`strictReview === true`): never auto-archive until user explicitly clicks Accept.
        if (!strictReview && existing.lastUnreadInOrca === true && c.unreadInOrca === false) {
          bucket = 'archived'
          persisted.overlays[c.id] = {
            ...existing,
            mode: 'archived',
            lastUnreadInOrca: false,
            ackedActivityAt: Math.max(now, c.lastActivityAt)
          }
          persistedChanged = true
        } else {
          bucket = 'review'
          if (existing.lastUnreadInOrca !== c.unreadInOrca) {
            persisted.overlays[c.id] = {
              ...existing,
              lastUnreadInOrca: c.unreadInOrca
            }
            persistedChanged = true
          }
        }
      }
    }

    items.push({
      id: c.id,
      sourceKind: c.sourceKind,
      bucket,
      hostId: c.hostId,
      hostName: c.hostName,
      hostOffline: offlineHostIds.has(c.hostId),
      environmentSelector: c.environmentSelector,
      remoteRuntimeId: c.remoteRuntimeId ?? null,
      project: c.project,
      worktreeName: c.worktreeName,
      branch: c.branch,
      workspaceId: c.workspaceId,
      workspaceIdentityKey: c.workspaceIdentityKey ?? null,
      workspacePath: c.workspacePath ?? null,
      botName: c.botName,
      botChatId: c.botChatId,
      botItemUid: c.botItemUid,
      botItemNumber: c.botItemNumber,
      orcaSessionId: c.orcaSessionId,
      paneKey: c.paneKey,
      terminalId: c.terminalId,
      sessionKind: c.sessionKind,
      agentType: c.agentType,
      title: c.title,
      lastAsked: c.lastAsked,
      lastSaid: c.lastSaid,
      note,
      rawState: c.rawState,
      unreadInOrca: c.unreadInOrca,
      strictReview,
      lastActivityAt: c.lastActivityAt,
      enteredBucketAt: enteredAt,
      snoozedUntil,
      escalated,
      reminderDue,
      decisionEventId: c.decisionEventId,
      decisionContext: c.decisionContext,
      decisionQuestions: c.decisionQuestions,
      subagents: c.subagents,
      activeSubagentCount: c.activeSubagentCount,
      isBubbledSubagent: c.isBubbledSubagent
    })
  }

  // 5) Add custom freeform todos
  for (const todo of persisted.customTodos) {
    const due = !todo.done && todo.remindAt !== null && todo.remindAt <= now
    if (due && settings.notifyOnReminderDue) {
      maybeNotify({
        dedupeKey: `todo-due:${todo.id}:${todo.remindAt}`,
        title: `⏰ 待办提醒：${todo.title}`,
        body: todo.note || `${todo.hostName} · ${todo.project}`,
        kind: 'reminder'
      })
    }
    items.push(customTodoToItem(todo, due))
  }

  // Prune old notification dedupe keys older than 14 days to keep storage tiny
  const pruneCutoff = now - 14 * 24 * 60 * 60 * 1000
  for (const [k, ts] of Object.entries(persisted.notifiedKeys)) {
    if (ts < pruneCutoff) {
      delete persisted.notifiedKeys[k]
      persistedChanged = true
    }
  }

  const sorted = sortItems(items)
  const counts = computeCounts(sorted)

  return {
    snapshot: {
      updatedAt: now,
      syncing: false,
      lastError: params.lastError ?? null,
      hosts: raw.hosts,
      items: sorted,
      counts,
      focusedWorkspace,
      escalationMinutes: settings.escalationMinutes,
      pinSidebar: settings.pinSidebar
    },
    persisted,
    persistedChanged,
    notifications
  }
}

function customTodoToItem(todo: CustomTodo, due: boolean): InboxItem {
  return {
    id: `todo:${todo.id}`,
    sourceKind: 'custom-todo',
    bucket: todo.done ? 'archived' : 'todo',
    hostId: todo.hostId,
    hostName: todo.hostName,
    project: todo.project || '个人待办',
    worktreeName: null,
    branch: null,
    workspaceId: todo.workspaceId,
    botName: todo.botName,
    botChatId: null,
    botItemUid: null,
    botItemNumber: null,
    orcaSessionId: null,
    paneKey: null,
    terminalId: null,
    sessionKind: 'todo',
    agentType: null,
    title: todo.title,
    lastAsked: '',
    lastSaid: '',
    note: todo.note,
    rawState: todo.done ? 'done' : 'idle',
    unreadInOrca: false,
    strictReview: false,
    lastActivityAt: todo.updatedAt,
    enteredBucketAt: todo.createdAt,
    snoozedUntil: todo.remindAt,
    escalated: false,
    reminderDue: due,
    subagents: [],
    activeSubagentCount: 0,
    todoDone: todo.done
  }
}

export function applyUserAction(
  persisted: PersistedState,
  item: InboxItem | undefined,
  input: {
    itemId: string
    action: 'archive' | 'review' | 'todo' | 'snooze' | 'unsnooze' | 'lock' | 'unlock'
    snoozeUntil?: number
    note?: string
  },
  now: number
): PersistedState {
  const next: PersistedState = {
    ...persisted,
    overlays: { ...persisted.overlays },
    customTodos: persisted.customTodos.slice(),
    notifiedKeys: { ...persisted.notifiedKeys }
  }

  // Handle custom todo actions cleanly
  if (input.itemId.startsWith('todo:')) {
    const todoId = input.itemId.slice('todo:'.length)
    next.customTodos = next.customTodos.map((t) => {
      if (t.id !== todoId) return t
      if (input.action === 'archive') {
        return { ...t, done: true, doneAt: now, updatedAt: now }
      }
      if (input.action === 'review' || input.action === 'todo') {
        return { ...t, done: false, doneAt: null, updatedAt: now, note: input.note ?? t.note }
      }
      if (input.action === 'snooze') {
        return {
          ...t,
          done: false,
          remindAt: input.snoozeUntil ?? now + 30 * 60 * 1000,
          updatedAt: now
        }
      }
      if (input.action === 'unsnooze') {
        return { ...t, remindAt: null, updatedAt: now }
      }
      return t
    })
    return next
  }

  const prev = next.overlays[input.itemId]
  const baseNote = input.note !== undefined ? input.note : (prev?.note ?? '')
  const activityWatermark = Math.max(now, item?.lastActivityAt ?? 0)

  if (input.action === 'archive') {
    next.overlays[input.itemId] = {
      mode: 'archived',
      strictReview: false,
      lastUnreadInOrca: item?.unreadInOrca ?? prev?.lastUnreadInOrca,
      ackedActivityAt: activityWatermark,
      enteredAt: prev?.enteredAt ?? now,
      snoozedUntil: null,
      note: baseNote
    }
  } else if (input.action === 'review') {
    next.overlays[input.itemId] = {
      mode: 'review',
      strictReview: prev?.strictReview ?? false,
      lastUnreadInOrca: item?.unreadInOrca ?? prev?.lastUnreadInOrca,
      ackedActivityAt: prev?.ackedActivityAt ?? 0,
      enteredAt: now,
      snoozedUntil: null,
      note: baseNote
    }
  } else if (input.action === 'lock') {
    next.overlays[input.itemId] = {
      mode: prev?.mode === 'todo' ? 'todo' : 'review',
      strictReview: true,
      lastUnreadInOrca: item?.unreadInOrca ?? prev?.lastUnreadInOrca,
      ackedActivityAt: prev?.ackedActivityAt ?? 0,
      enteredAt: prev?.enteredAt ?? now,
      snoozedUntil: prev?.snoozedUntil ?? null,
      note: baseNote,
      wakeBucket: prev?.wakeBucket
    }
  } else if (input.action === 'unlock') {
    next.overlays[input.itemId] = {
      mode: prev?.mode ?? 'review',
      strictReview: false,
      lastUnreadInOrca: item?.unreadInOrca ?? prev?.lastUnreadInOrca,
      ackedActivityAt: prev?.ackedActivityAt ?? 0,
      enteredAt: prev?.enteredAt ?? now,
      snoozedUntil: prev?.snoozedUntil ?? null,
      note: baseNote,
      wakeBucket: prev?.wakeBucket
    }
  } else if (input.action === 'todo') {
    next.overlays[input.itemId] = {
      mode: 'todo',
      strictReview: prev?.strictReview ?? false,
      lastUnreadInOrca: item?.unreadInOrca ?? prev?.lastUnreadInOrca,
      ackedActivityAt: activityWatermark,
      enteredAt: now,
      snoozedUntil: input.snoozeUntil ?? prev?.snoozedUntil ?? null,
      note: baseNote,
      wakeBucket: 'todo'
    }
  } else if (input.action === 'snooze') {
    const wakeBucket =
      item?.bucket === 'decision' ? 'decision' : item?.bucket === 'todo' ? 'todo' : 'review'
    next.overlays[input.itemId] = {
      mode: prev?.mode ?? 'review',
      strictReview: prev?.strictReview ?? false,
      lastUnreadInOrca: item?.unreadInOrca ?? prev?.lastUnreadInOrca,
      ackedActivityAt: prev?.ackedActivityAt ?? 0,
      enteredAt: prev?.enteredAt ?? now,
      snoozedUntil: input.snoozeUntil ?? now + 30 * 60 * 1000,
      note: baseNote,
      wakeBucket
    }
  } else if (input.action === 'unsnooze') {
    next.overlays[input.itemId] = {
      mode: prev?.wakeBucket === 'todo' ? 'todo' : 'review',
      strictReview: prev?.strictReview ?? false,
      lastUnreadInOrca: item?.unreadInOrca ?? prev?.lastUnreadInOrca,
      ackedActivityAt: prev?.ackedActivityAt ?? 0,
      enteredAt: now,
      snoozedUntil: null,
      note: baseNote
    }
  }

  return next
}

export function applyItemNote(
  persisted: PersistedState,
  itemId: string,
  note: string,
  now: number
): PersistedState {
  const next: PersistedState = {
    ...persisted,
    overlays: { ...persisted.overlays },
    customTodos: persisted.customTodos.slice(),
    notifiedKeys: { ...persisted.notifiedKeys }
  }
  if (itemId.startsWith('todo:')) {
    const todoId = itemId.slice('todo:'.length)
    next.customTodos = next.customTodos.map((t) =>
      t.id === todoId ? { ...t, note, updatedAt: now } : t
    )
    return next
  }
  const prev = next.overlays[itemId]
  next.overlays[itemId] = {
    mode: prev?.mode ?? 'review',
    ackedActivityAt: prev?.ackedActivityAt ?? 0,
    enteredAt: prev?.enteredAt ?? now,
    snoozedUntil: prev?.snoozedUntil ?? null,
    note,
    wakeBucket: prev?.wakeBucket
  }
  return next
}

export function formatDecisionReplyText(
  answers: ReadonlyArray<{ prompt: string; selected: string[] }>,
  comment?: string
): string {
  const lines: string[] = []
  for (const ans of answers) {
    const chosen = ans.selected.map((s) => s.trim()).filter(Boolean)
    if (chosen.length === 0) continue
    if (answers.length === 1 && !ans.prompt.trim()) {
      lines.push(chosen.join('、'))
    } else {
      lines.push(`${ans.prompt.trim()} → ${chosen.join('、')}`)
    }
  }
  const extra = comment?.trim()
  if (extra) lines.push(extra)
  return lines.join('\n')
}
