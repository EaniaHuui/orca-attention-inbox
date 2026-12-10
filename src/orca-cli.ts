import { execFile } from 'node:child_process'
import { accessSync, constants } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import type {
  AgentRunState,
  DecisionOption,
  DecisionQuestion,
  HostInfo,
  RawBotChat,
  RawBotDecisionItem,
  RawDiscoveryBundle,
  RawWorkspace,
  RawWorkspaceAgent
} from './types'

const execFileAsync = promisify(execFile)

let cachedBinary: string | null = null

function isExecutable(filePath: string): boolean {
  try {
    accessSync(filePath, constants.X_OK)
    return true
  } catch {
    return false
  }
}

export function resolveOrcaBinary(): string {
  if (cachedBinary) return cachedBinary

  const envBin = process.env.ORCA_CLI_COMMAND?.trim()
  if (envBin && isExecutable(envBin)) {
    cachedBinary = envBin
    return envBin
  }

  const home = homedir()
  const candidates: string[] =
    process.platform === 'linux'
      ? [
          join(home, '.config', 'orca', 'linux-orca-cli-shim', 'orca'),
          join(home, '.local', 'bin', 'orca-ide'),
          '/opt/Orca/resources/bin/orca-ide',
          '/usr/local/bin/orca-ide'
        ]
      : process.platform === 'darwin'
        ? [
            '/Applications/Orca.app/Contents/Resources/bin/orca',
            '/Applications/Orca Agents.app/Contents/Resources/bin/orca',
            join(home, 'Applications', 'Orca.app', 'Contents', 'Resources', 'bin', 'orca'),
            '/opt/homebrew/bin/orca',
            join(home, '.local', 'bin', 'orca'),
            '/usr/local/bin/orca'
          ]
        : [
            join(home, 'AppData', 'Local', 'Programs', 'Orca', 'resources', 'bin', 'orca.exe'),
            'orca.exe',
            'orca'
          ]

  for (const candidate of candidates) {
    if (isExecutable(candidate)) {
      cachedBinary = candidate
      return candidate
    }
  }

  // Fallback: never invoke bare `orca` on Linux (GNOME screen reader)
  cachedBinary = process.platform === 'linux' ? 'orca-ide' : 'orca'
  return cachedBinary
}

export interface CliResult<T> {
  ok: boolean
  result?: T
  error?: string
  runtimeId?: string
}

export async function runOrcaJson<T>(
  args: string[],
  timeoutMs = 15_000
): Promise<CliResult<T>> {
  const bin = resolveOrcaBinary()
  const finalArgs = args.includes('--json') ? args : [...args, '--json']
  try {
    const { stdout } = await execFileAsync(bin, finalArgs, {
      timeout: timeoutMs,
      maxBuffer: 12 * 1024 * 1024,
      windowsHide: true,
      env: { ...process.env }
    })
    const trimmed = stdout.trim()
    if (!trimmed) {
      return { ok: false, error: 'Empty output from Orca CLI' }
    }
    const parsed = JSON.parse(trimmed) as {
      ok?: boolean
      result?: T
      error?: { message?: string; code?: string }
      _meta?: { runtimeId?: string }
    }
    if (parsed.ok === false) {
      return {
        ok: false,
        error: parsed.error?.message || parsed.error?.code || 'Orca CLI returned ok=false'
      }
    }
    return { ok: true, result: parsed.result, runtimeId: parsed._meta?.runtimeId }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    return { ok: false, error: message }
  }
}

function normalizeAgentState(raw: unknown): AgentRunState {
  if (raw === 'working' || raw === 'blocked' || raw === 'waiting' || raw === 'done') {
    return raw
  }
  if (raw === 'permission') return 'blocked'
  return 'idle'
}

function cleanBranchName(raw: unknown): string | null {
  if (typeof raw !== 'string') return null
  const cleaned = raw.trim().replace(/^refs\/heads\//, '')
  return cleaned || null
}

function cleanSingleLine(raw: unknown, maxLen = 220): string {
  if (typeof raw !== 'string') return ''
  const compact = raw.replace(/\s+/g, ' ').trim()
  if (compact.length <= maxLen) return compact
  return `${compact.slice(0, maxLen - 1)}…`
}

function cleanMarkdownPreview(raw: unknown, maxLines = 6, maxChars = 420): string {
  if (typeof raw !== 'string') return ''
  const normalized = raw.replace(/\r\n/g, '\n').trim()
  if (!normalized) return ''
  const rawLines = normalized.split('\n')
  const kept: string[] = []
  let chars = 0
  let truncated = false
  for (const line of rawLines) {
    const trimmedEnd = line.trimEnd()
    // Collapse consecutive blank lines
    if (!trimmedEnd && kept.length > 0 && kept[kept.length - 1] === '') continue
    if (kept.length >= maxLines || chars + trimmedEnd.length > maxChars) {
      truncated = true
      const remain = Math.max(0, maxChars - chars)
      if (kept.length < maxLines && remain > 20) {
        kept.push(`${trimmedEnd.slice(0, remain - 1)}…`)
      }
      break
    }
    kept.push(trimmedEnd)
    chars += trimmedEnd.length + 1
  }
  const joined = kept.join('\n').trim()
  return truncated && !joined.endsWith('…') ? `${joined}\n…` : joined
}

function extractQuestions(rawQuestion: unknown): {
  eventId: string | null
  text: string
  context: string | null
  questions: DecisionQuestion[]
} {
  if (!rawQuestion || typeof rawQuestion !== 'object') {
    return { eventId: null, text: '', context: null, questions: [] }
  }
  const q = rawQuestion as Record<string, unknown>
  const eventId = typeof q.eventId === 'string' ? q.eventId : null
  const text = typeof q.text === 'string' ? q.text : typeof q.gist === 'string' ? q.gist : ''
  const context = typeof q.gist === 'string' ? q.gist : null
  const rawDecisions = Array.isArray(q.decisions) ? q.decisions : []
  const questions: DecisionQuestion[] = []
  for (const item of rawDecisions) {
    if (!item || typeof item !== 'object') continue
    const d = item as Record<string, unknown>
    const prompt = typeof d.prompt === 'string' ? d.prompt.trim() : ''
    if (!prompt) continue
    const rawOptions = Array.isArray(d.options) ? d.options : []
    const options: DecisionOption[] = []
    for (const opt of rawOptions) {
      if (!opt || typeof opt !== 'object') continue
      const o = opt as Record<string, unknown>
      const label = typeof o.label === 'string' ? o.label.trim() : ''
      if (!label) continue
      options.push({
        label,
        detail: typeof o.detail === 'string' && o.detail.trim() ? o.detail.trim() : undefined,
        recommended: o.recommended === true
      })
    }
    questions.push({
      prompt,
      options,
      multi: d.multi === true
    })
  }
  return { eventId, text, context, questions }
}

interface RawCliHost {
  kind?: string
  name?: string
  id?: string
  machineName?: string
  connected?: boolean
}

interface RawCliWorktree {
  worktreeId?: string
  identity?: { key?: string } | null
  path?: string | null
  hostId?: string
  repo?: string
  displayName?: string
  branch?: string | null
  isArchived?: boolean
  bot?: string | null
  botHome?: boolean
  unread?: boolean
  lastActivityAt?: number | null
  agents?: Array<{
    paneKey?: string
    orcaSessionId?: string | null
    terminalId?: string | null
    parentPaneKey?: string | null
    state?: string
    agentType?: string
    prompt?: string | null
    taskTitle?: string | null
    displayName?: string | null
    conversationName?: string | null
    lastAssistantMessage?: string | null
    updatedAt?: number | null
    mainAgent?: {
      state?: string
      stateStartedAt?: number
    } | null
    activity?: {
      title?: string | null
    } | null
  }>
}

interface RawCliAgent {
  orcaSessionId?: string
  kind?: string
  agent?: string
  state?: string
  worktreeId?: string
  workspace?: string
  repo?: string
  hostId?: string
  paneKey?: string
  terminalId?: string
  title?: string
  lastAssistantMessage?: string
  updatedAt?: number
}

interface RawCliBot {
  id?: string
  name?: string
  agent?: string
  paused?: boolean
}

interface RawCliBotChat {
  id?: string
  title?: string
  lastActivityAt?: number
  lastAsked?: string
  lastSaid?: string
  home?: boolean
  closed?: boolean
}

interface RawCliBotItem {
  uid?: string
  number?: number
  title?: string
  status?: string
  chat?: { id?: string; title?: string | null }
  question?: unknown
  snoozedUntil?: number | null
  updatedAt?: number
  lastActivityAt?: number
}

interface RawCliEnvironment {
  id?: string
  name?: string
  hostName?: string
  machineName?: string
}

async function discoverSingleRuntime(
  envSelector: string | undefined,
  envDisplayName: string | undefined,
  localHostMap: Map<string, HostInfo>
): Promise<{
  hosts: HostInfo[]
  workspaces: RawWorkspace[]
  botChats: RawBotChat[]
  botDecisions: RawBotDecisionItem[]
  reachable: boolean
}> {
  const envFlags = envSelector ? ['--environment', envSelector] : []
  const [wtRes, agentRes, botRes] = await Promise.all([
    runOrcaJson<{ worktrees?: RawCliWorktree[] }>(['worktree', 'ps', ...envFlags], 15_000),
    runOrcaJson<{ agents?: RawCliAgent[] }>(['agent', 'list', ...envFlags], 15_000),
    runOrcaJson<{ bots?: RawCliBot[] }>(['bot', 'list', ...envFlags], 12_000)
  ])

  if (!wtRes.ok && !agentRes.ok && !botRes.ok) {
    return { hosts: [], workspaces: [], botChats: [], botDecisions: [], reachable: false }
  }

  const defaultHostId = envSelector ? `env:${envSelector}` : 'local'
  const defaultHostName =
    envDisplayName || localHostMap.get('local')?.name || '本机'
  const remoteRuntimeId = envSelector
    ? (wtRes.runtimeId ?? agentRes.runtimeId ?? botRes.runtimeId ?? null)
    : null

  const resolveHostMeta = (rawHostId?: string | null): { hostId: string; hostName: string } => {
    if (envSelector) {
      return { hostId: defaultHostId, hostName: defaultHostName }
    }
    const hid = rawHostId || 'local'
    const direct = localHostMap.get(hid) ?? localHostMap.get(hid.replace(/^ssh:/, ''))
    if (direct) {
      return { hostId: direct.id, hostName: direct.name }
    }
    return { hostId: hid, hostName: hid === 'local' ? defaultHostName : hid }
  }

  // Index agent list by sessionId & paneKey to enrich sessionKind / terminalId / title
  const agentListBySession = new Map<string, RawCliAgent>()
  const agentListByPane = new Map<string, RawCliAgent>()
  const cliAgents = agentRes.result?.agents ?? []
  for (const ag of cliAgents) {
    if (ag.orcaSessionId) agentListBySession.set(ag.orcaSessionId, ag)
    if (ag.paneKey) agentListByPane.set(ag.paneKey, ag)
  }

  const workspaces: RawWorkspace[] = []
  const seenSessions = new Set<string>()
  const seenPanes = new Set<string>()

  for (const wt of wtRes.result?.worktrees ?? []) {
    if (wt.isArchived) continue
    const wtId = wt.worktreeId || ''
    if (!wtId) continue
    const { hostId, hostName } = resolveHostMeta(wt.hostId)
    const agents: RawWorkspaceAgent[] = []

    for (const a of wt.agents ?? []) {
      const paneKey = a.paneKey || a.orcaSessionId || `${wtId}:agent`
      const extra =
        (a.orcaSessionId ? agentListBySession.get(a.orcaSessionId) : undefined) ??
        agentListByPane.get(paneKey)

      const sessionId = a.orcaSessionId || extra?.orcaSessionId || null
      if (sessionId) seenSessions.add(sessionId)
      seenPanes.add(paneKey)

      const kind: 'chat' | 'terminal' =
        extra?.kind === 'terminal' || (!sessionId && !paneKey.startsWith('structured-agent-session-'))
          ? 'terminal'
          : 'chat'

      const state = normalizeAgentState(a.state ?? a.mainAgent?.state ?? extra?.state)
      const updatedAt =
        a.updatedAt ?? extra?.updatedAt ?? wt.lastActivityAt ?? Date.now()
      const stateStartedAt = a.mainAgent?.stateStartedAt ?? updatedAt

      const convName = a.conversationName?.trim() || ''
      const actTitle = a.activity?.title?.trim() || ''
      const wsOwnerName = (wt.bot || wt.displayName || '').trim().toLowerCase()
      const convRepeatsOwner = Boolean(convName && wsOwnerName && convName.toLowerCase() === wsOwnerName)
      const resolvedTitle =
        (!convRepeatsOwner && convName) ||
        actTitle ||
        a.taskTitle?.trim() ||
        a.displayName?.trim() ||
        extra?.title?.trim() ||
        convName ||
        wt.displayName ||
        wt.repo ||
        '未命名会话'

      agents.push({
        paneKey,
        orcaSessionId: sessionId,
        terminalId: a.terminalId ?? extra?.terminalId ?? null,
        parentPaneKey: a.parentPaneKey ?? null,
        state,
        agentType: a.agentType || extra?.agent || 'agent',
        sessionKind: kind,
        title: resolvedTitle,
        prompt: cleanSingleLine(a.prompt, 240),
        lastAssistantMessage: cleanMarkdownPreview(
          a.lastAssistantMessage ?? extra?.lastAssistantMessage,
          6,
          420
        ),
        updatedAt,
        stateStartedAt
      })
    }

    workspaces.push({
      workspaceId: wtId,
      identityKey: wt.identity?.key ?? null,
      path: wt.path ?? null,
      hostId,
      hostName,
      environmentSelector: envSelector,
      remoteRuntimeId,
      repo: wt.repo || wt.displayName || '未分组',
      displayName: wt.displayName || wt.repo || wtId,
      branch: cleanBranchName(wt.branch),
      unread: wt.unread === true,
      lastActivityAt: wt.lastActivityAt ?? 0,
      botName: wt.bot || null,
      botHome: wt.botHome === true,
      agents
    })
  }

  // Catch any standalone sessions from `agent list` that didn't appear in `worktree ps`
  for (const ag of cliAgents) {
    if (ag.orcaSessionId && seenSessions.has(ag.orcaSessionId)) continue
    if (ag.paneKey && seenPanes.has(ag.paneKey)) continue
    const wtId = ag.worktreeId || `orphan:${ag.orcaSessionId || ag.paneKey || 'unknown'}`
    const { hostId, hostName } = resolveHostMeta(ag.hostId)
    let ws = workspaces.find((w) => w.workspaceId === wtId && w.hostId === hostId)
    if (!ws) {
      ws = {
        workspaceId: wtId,
        hostId,
        hostName,
        environmentSelector: envSelector,
        remoteRuntimeId,
        repo: ag.repo || ag.workspace || '未分组',
        displayName: ag.workspace || ag.repo || wtId,
        branch: null,
        unread: false,
        lastActivityAt: ag.updatedAt ?? 0,
        botName: null,
        botHome: false,
        agents: []
      }
      workspaces.push(ws)
    }
    ws.agents.push({
      paneKey: ag.paneKey || ag.orcaSessionId || wtId,
      orcaSessionId: ag.orcaSessionId || null,
      terminalId: ag.terminalId || null,
      parentPaneKey: null,
      state: normalizeAgentState(ag.state),
      agentType: ag.agent || 'agent',
      sessionKind: ag.kind === 'terminal' ? 'terminal' : 'chat',
      title: ag.title || ag.workspace || '未命名会话',
      prompt: '',
      lastAssistantMessage: cleanMarkdownPreview(ag.lastAssistantMessage, 6, 420),
      updatedAt: ag.updatedAt ?? Date.now(),
      stateStartedAt: ag.updatedAt ?? Date.now()
    })
  }

  // Discover all Bots: chats + needs_you items in parallel
  const botChats: RawBotChat[] = []
  const botDecisions: RawBotDecisionItem[] = []
  const bots = botRes.result?.bots ?? []

  await Promise.all(
    bots.map(async (bot) => {
      const botName = bot.name?.trim()
      const botId = bot.id || botName || ''
      if (!botName) return

      const [chatsRes, itemsRes] = await Promise.all([
        runOrcaJson<{ chats?: RawCliBotChat[] }>(
          ['bot', 'chats', '--bot', botName, ...envFlags],
          10_000
        ),
        runOrcaJson<{ items?: RawCliBotItem[] }>(
          ['bot', 'item', 'list', '--bot', botName, '--status', 'needs_you', ...envFlags],
          10_000
        )
      ])

      for (const ch of chatsRes.result?.chats ?? []) {
        if (!ch.id) continue
        botChats.push({
          hostId: defaultHostId,
          hostName: defaultHostName,
          environmentSelector: envSelector,
          remoteRuntimeId,
          botId,
          botName,
          botPaused: bot.paused === true,
          chatId: ch.id,
          title: ch.title || (ch.home ? 'Home 主对话' : '未命名对话'),
          home: ch.home === true,
          closed: ch.closed === true,
          lastActivityAt: ch.lastActivityAt ?? 0,
          lastAsked: cleanSingleLine(ch.lastAsked, 240),
          lastSaid: cleanMarkdownPreview(ch.lastSaid, 6, 420)
        })
      }

      for (const item of itemsRes.result?.items ?? []) {
        if (!item.uid) continue
        const q = extractQuestions(item.question)
        botDecisions.push({
          hostId: defaultHostId,
          hostName: defaultHostName,
          environmentSelector: envSelector,
          remoteRuntimeId,
          botId,
          botName,
          uid: item.uid,
          number: item.number ?? 0,
          title: item.title || `事项 #${item.number ?? ''}`,
          status: item.status || 'needs_you',
          chatId: item.chat?.id || '',
          chatTitle: item.chat?.title || 'Home 主对话',
          eventId: q.eventId,
          questionText: cleanMarkdownPreview(q.text, 6, 420),
          questionContext: q.context,
          questions: q.questions,
          snoozedUntil: typeof item.snoozedUntil === 'number' ? item.snoozedUntil : null,
          updatedAt: item.updatedAt ?? item.lastActivityAt ?? Date.now()
        })
      }
    })
  )

  return { hosts: [], workspaces, botChats, botDecisions, reachable: true }
}

export async function discoverAllSources(
  includePairedEnvironments: boolean
): Promise<RawDiscoveryBundle> {
  const [hostListRes, envListRes] = await Promise.all([
    runOrcaJson<{ hosts?: RawCliHost[] }>(['host', 'list'], 10_000),
    includePairedEnvironments
      ? runOrcaJson<{ environments?: RawCliEnvironment[] }>(['environment', 'list'], 10_000)
      : Promise.resolve<CliResult<{ environments?: RawCliEnvironment[] }>>({
          ok: true,
          result: { environments: [] }
        })
  ])

  const hosts: HostInfo[] = []
  const localHostMap = new Map<string, HostInfo>()

  for (const h of hostListRes.result?.hosts ?? []) {
    if (h.kind === 'local') {
      const info: HostInfo = {
        id: 'local',
        name: h.machineName || h.name || '本机',
        kind: 'local',
        status: 'online'
      }
      hosts.push(info)
      localHostMap.set('local', info)
    } else if (h.kind === 'ssh' && h.id) {
      const canonicalId = h.id.startsWith('ssh:') ? h.id : `ssh:${h.id}`
      const info: HostInfo = {
        id: canonicalId,
        name: h.name || h.id,
        kind: 'ssh',
        status: h.connected ? 'online' : 'offline'
      }
      hosts.push(info)
      localHostMap.set(canonicalId, info)
      localHostMap.set(h.id, info)
    }
  }

  if (!localHostMap.has('local')) {
    const fallbackLocal: HostInfo = { id: 'local', name: '本机', kind: 'local', status: 'online' }
    hosts.unshift(fallbackLocal)
    localHostMap.set('local', fallbackLocal)
  }

  const workspaces: RawWorkspace[] = []
  const botChats: RawBotChat[] = []
  const botDecisions: RawBotDecisionItem[] = []

  // Discover local runtime (includes connected SSH hosts' workspaces)
  const localData = await discoverSingleRuntime(undefined, undefined, localHostMap)
  workspaces.push(...localData.workspaces)
  botChats.push(...localData.botChats)
  botDecisions.push(...localData.botDecisions)

  // Discover saved paired remote Orca servers (environments)
  if (includePairedEnvironments) {
    const envs = envListRes.result?.environments ?? []
    await Promise.all(
      envs.map(async (env) => {
        const selector = env.id || env.name
        if (!selector) return
        const displayName = env.name || env.machineName || env.hostName || selector
        const remote = await discoverSingleRuntime(selector, displayName, localHostMap)
        hosts.push({
          id: `env:${selector}`,
          name: displayName,
          kind: 'environment',
          status: remote.reachable ? 'online' : 'offline',
          environmentSelector: selector
        })
        if (remote.reachable) {
          workspaces.push(...remote.workspaces)
          botChats.push(...remote.botChats)
          botDecisions.push(...remote.botDecisions)
        }
      })
    )
  }

  return { hosts, workspaces, botChats, botDecisions }
}

export async function readFullSessionContent(
  orcaSessionId: string,
  environmentSelector?: string
): Promise<string> {
  const sessionRef = orcaSessionId.startsWith('orca_session_id:')
    ? orcaSessionId
    : `orca_session_id:${orcaSessionId}`
  const envFlags = environmentSelector ? ['--environment', environmentSelector] : []
  const res = await runOrcaJson<{
    entries?: Array<{ kind?: string; role?: string; text?: string; name?: string }>
  }>(['agent', 'read', sessionRef, '--limit', '12', ...envFlags], 15_000)

  if (!res.ok || !res.result?.entries) {
    throw new Error(res.error || '无法读取完整会话内容')
  }

  const messages = res.result.entries.filter(
    (e) => e.kind === 'message' && typeof e.text === 'string' && e.text.trim().length > 0
  )
  if (messages.length === 0) {
    return '（暂无文本消息记录）'
  }

  // Show the latest user prompt + assistant reply (up to last 3 messages, capped safely)
  const recent = messages.slice(-3)
  const formatted = recent
    .map((m) => {
      const who = m.role === 'user' ? '### 你上次问' : '### 助手最新回复'
      return `${who}\n\n${m.text!.trim()}`
    })
    .join('\n\n---\n\n')

  return formatted.length > 14_000 ? `${formatted.slice(0, 14_000)}\n\n…（内容过长，已截断）` : formatted
}

export async function readFullBotItemContent(
  itemUid: string,
  environmentSelector?: string
): Promise<string> {
  const envFlags = environmentSelector ? ['--environment', environmentSelector] : []
  const res = await runOrcaJson<{
    item?: {
      number?: number
      title?: string
      description?: string | null
      doneMeans?: string | null
      question?: { text?: string } | null
    }
    events?: Array<{ kind?: string; data?: { text?: string }; at?: number }>
  }>(['bot', 'item', 'show', itemUid, ...envFlags], 12_000)

  if (!res.ok || !res.result?.item) {
    throw new Error(res.error || '无法读取 Bot 事项详情')
  }

  const it = res.result.item
  const parts: string[] = [`### #${it.number ?? ''} ${it.title || ''}`]
  if (it.description) parts.push(`**背景说明**\n\n${it.description}`)
  if (it.question?.text) parts.push(`**当前等待你拍板**\n\n${it.question.text}`)
  if (it.doneMeans) parts.push(`**完成标准**\n\n${it.doneMeans}`)

  const comments = (res.result.events ?? [])
    .filter((e) => e.kind === 'commented' && typeof e.data?.text === 'string')
    .slice(-3)
  if (comments.length > 0) {
    parts.push('**最近记录**\n\n' + comments.map((c) => `- ${c.data!.text!.trim()}`).join('\n'))
  }

  const joined = parts.join('\n\n---\n\n')
  return joined.length > 14_000 ? `${joined.slice(0, 14_000)}\n\n…（内容过长，已截断）` : joined
}

export async function sendChatMessage(
  orcaSessionId: string,
  text: string,
  environmentSelector?: string
): Promise<CliResult<unknown>> {
  const sessionRef = orcaSessionId.startsWith('orca_session_id:')
    ? orcaSessionId
    : `orca_session_id:${orcaSessionId}`
  const envFlags = environmentSelector ? ['--environment', environmentSelector] : []
  return runOrcaJson(['agent', 'send', sessionRef, text, ...envFlags], 15_000)
}

export async function openBotChatTab(
  botName: string,
  chatId: string,
  environmentSelector?: string
): Promise<CliResult<{ focused?: boolean }>> {
  const envFlags = environmentSelector ? ['--environment', environmentSelector] : []
  return runOrcaJson<{ focused?: boolean }>(
    ['bot', 'chats', 'open', chatId, '--bot', botName, '--focus', ...envFlags],
    10_000
  )
}

let cachedPluginKey: string | null = null

export async function openPluginSidebar(panelId: string): Promise<{ ok: boolean; error?: string }> {
  if (!cachedPluginKey) {
    const listRes = await runOrcaJson<{
      plugins?: Array<{ pluginKey?: string; panels?: Array<{ id?: string }> }>
    }>(['plugin', 'list'], 8_000)

    const plugins = listRes.result?.plugins ?? []
    const match =
      plugins.find((p) => p.pluginKey?.toLowerCase().endsWith('.attention-inbox')) ??
      plugins.find((p) => p.panels?.some((panel) => panel.id === panelId))
    cachedPluginKey = match?.pluginKey || 'local.attention-inbox'
  }
  const res = await runOrcaJson(['plugin', 'open', cachedPluginKey, '--panel', panelId], 8_000)
  if (!res.ok) {
    cachedPluginKey = null
    return { ok: false, error: res.error }
  }
  return { ok: true }
}

export async function activateRemoteWorktree(
  selector: string,
  environmentSelector?: string
): Promise<CliResult<unknown>> {
  const envFlags = environmentSelector ? ['--environment', environmentSelector] : []
  return runOrcaJson(['worktree', 'activate', '--worktree', selector, ...envFlags], 10_000)
}
