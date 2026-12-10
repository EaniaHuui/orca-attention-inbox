import type { InboxBucket, InboxItem } from './types'

export type SourceFilter = 'all' | 'projects' | 'bots' | 'todos'
export type ViewMode = 'queue' | 'grouped'

export function computeSnoozeTimestamp(preset: '30m' | '2h' | 'tomorrow9', now = Date.now()): number {
  if (preset === '30m') return now + 30 * 60 * 1000
  if (preset === '2h') return now + 2 * 60 * 60 * 1000
  const d = new Date(now)
  d.setDate(d.getDate() + 1)
  d.setHours(9, 0, 0, 0)
  return d.getTime()
}

export function formatClockLabel(ts: number): string {
  const d = new Date(ts)
  const now = new Date()
  const pad = (n: number) => String(n).padStart(2, '0')
  const hhmm = `${pad(d.getHours())}:${pad(d.getMinutes())}`
  if (
    d.getFullYear() === now.getFullYear() &&
    d.getMonth() === now.getMonth() &&
    d.getDate() === now.getDate()
  ) {
    return `今天 ${hhmm}`
  }
  return `${d.getMonth() + 1}/${d.getDate()} ${hhmm}`
}

export function shortPreview(text: string, maxLen = 100): string {
  const clean = text.replace(/\s+/g, ' ').trim()
  if (clean.length <= maxLen) return clean
  return `${clean.slice(0, maxLen - 1)}…`
}

function isGenericTitle(item: InboxItem): boolean {
  const t = (item.title || '').trim().toLowerCase()
  if (!t || t === 'home' || t === 'home 主对话' || t === '未命名会话' || t === '未命名对话') {
    return true
  }
  if (item.botName && t === item.botName.toLowerCase()) return true
  if (item.project && t === item.project.toLowerCase()) return true
  return false
}

/**
 * Produces a meaningful 1-line headline so generic "Home" / bot-name titles
 * immediately tell you what the conversation is actually about.
 */
export function computeSmartHeadline(item: InboxItem): {
  headline: string
  usedAskedAsHeadline: boolean
} {
  if (!isGenericTitle(item)) {
    return { headline: shortPreview(item.title, 54), usedAskedAsHeadline: false }
  }
  const asked = shortPreview(item.lastAsked, 54)
  if (asked) {
    return { headline: asked, usedAskedAsHeadline: true }
  }
  const firstMeaningful = item.lastSaid
    .split('\n')
    .map((line) =>
      line
        .replace(/^(#{1,6}|>|[-*+]|\d+\.)\s*/, '')
        .replace(/\*\*|__|`/g, '')
        .trim()
    )
    .find((l) => l.length > 0)
  if (firstMeaningful) {
    return { headline: shortPreview(firstMeaningful, 54), usedAskedAsHeadline: false }
  }
  return { headline: shortPreview(item.title || item.project, 54), usedAskedAsHeadline: false }
}

/**
 * Keeps Markdown structure (bold, headings, bullets, inline code) readable in a compact sidebar card.
 */
export function compactMarkdownPreview(raw: string, maxLines = 4, maxChars = 240): string {
  if (!raw) return ''
  const lines = raw.replace(/\r\n/g, '\n').trim().split('\n')
  const kept: string[] = []
  let chars = 0
  let truncated = false

  for (const line of lines) {
    const clean = line.trimEnd()
    if (!clean && kept.length > 0 && kept[kept.length - 1] === '') continue
    if (kept.length >= maxLines || chars + clean.length > maxChars) {
      truncated = true
      const remain = Math.max(0, maxChars - chars)
      if (kept.length < maxLines && remain > 18) {
        kept.push(`${clean.slice(0, remain - 1)}…`)
      }
      break
    }
    kept.push(clean)
    chars += clean.length + 1
  }
  const result = kept.join('\n').trim()
  return truncated && !result.endsWith('…') ? `${result}\n…` : result
}

export function cleanBranchName(branch: string | null | undefined): string {
  if (!branch) return ''
  return branch.trim().replace(/^refs\/heads\//, '')
}

export function formatAgentBadge(agentType: string | null | undefined): string {
  if (!agentType) return ''
  const low = agentType.trim().toLowerCase()
  if (!low || low === 'agent' || low === 'bot') return ''
  if (low === 'claude' || low === 'claude-code') return 'Claude'
  if (low === 'antigravity') return 'AGY'
  if (low === 'codex') return 'Codex'
  if (low === 'gemini') return 'Gemini'
  if (low === 'opencode') return 'OpenCode'
  return agentType.trim()
}

export interface WorkspaceLocation {
  primary: string
  secondary: string
  isBot: boolean
  isTodo: boolean
}

export function formatWorkspaceLocation(item: InboxItem): WorkspaceLocation {
  if (item.sourceKind === 'bot-chat' || item.sourceKind === 'bot-decision') {
    return {
      primary: item.botName || item.project.replace(/^Bot\s*·\s*/, ''),
      secondary: '',
      isBot: true,
      isTodo: false
    }
  }
  if (item.sourceKind === 'custom-todo') {
    const cleanProj = (item.project || '个人待办').replace(/^Bot\s*·\s*/, '')
    return {
      primary: item.botName || cleanProj,
      secondary: item.botName ? '' : '',
      isBot: Boolean(item.botName),
      isTodo: !item.botName
    }
  }

  const project = (item.project || '未分组').trim()
  const worktree = (item.worktreeName || '').trim()
  const branch = cleanBranchName(item.branch)

  const worktreeDistinct = Boolean(worktree && worktree.toLowerCase() !== project.toLowerCase())
  const branchDistinct = Boolean(
    branch &&
      branch.toLowerCase() !== project.toLowerCase() &&
      (!worktreeDistinct ||
        branch.toLowerCase().replace(/\//g, '-') !== worktree.toLowerCase().replace(/\//g, '-'))
  )

  let secondary = ''
  if (worktreeDistinct && branchDistinct) {
    secondary = `${worktree} · ${branch}`
  } else if (worktreeDistinct) {
    secondary = worktree
  } else if (branch) {
    secondary = branch
  }

  return {
    primary: project,
    secondary,
    isBot: false,
    isTodo: false
  }
}

export function formatOwnerLabel(item: InboxItem): string {
  const loc = formatWorkspaceLocation(item)
  if (loc.isBot) return `Bot · ${loc.primary}`
  if (loc.secondary) return `${loc.primary} › ${loc.secondary}`
  return loc.primary
}

export function filterInboxItems(
  items: readonly InboxItem[],
  opts: {
    query: string
    source: SourceFilter
    hostId: string
  }
): InboxItem[] {
  const q = opts.query.trim().toLowerCase()
  return items.filter((item) => {
    if (opts.hostId !== 'all' && item.hostId !== opts.hostId) return false
    if (opts.source === 'projects' && item.sourceKind !== 'workspace-agent') return false
    if (
      opts.source === 'bots' &&
      item.sourceKind !== 'bot-chat' &&
      item.sourceKind !== 'bot-decision'
    ) {
      return false
    }
    if (opts.source === 'todos' && item.bucket !== 'todo' && item.sourceKind !== 'custom-todo') {
      return false
    }
    if (!q) return true
    const haystack = [
      item.hostName,
      item.project,
      item.worktreeName ?? '',
      item.branch ?? '',
      item.botName ?? '',
      item.title,
      item.lastAsked,
      item.lastSaid,
      item.note
    ]
      .join(' ')
      .toLowerCase()
    return haystack.includes(q)
  })
}

export interface ProjectGroup {
  key: string
  hostId: string
  hostName: string
  project: string
  secondary: string
  isBot: boolean
  isTodo: boolean
  decisionCount: number
  reviewCount: number
  todoCount: number
  workingCount: number
  items: InboxItem[]
}

export function groupItemsByOwner(items: readonly InboxItem[]): ProjectGroup[] {
  const active = items.filter((i) => i.bucket !== 'archived')
  const map = new Map<string, ProjectGroup>()

  for (const item of active) {
    const loc = formatWorkspaceLocation(item)
    const wsKey = loc.isBot
      ? `bot:${loc.primary.toLowerCase()}`
      : loc.isTodo
        ? `todo:${loc.primary.toLowerCase()}`
        : `ws:${loc.primary.toLowerCase()}::${(item.worktreeName || '').trim().toLowerCase()}::${cleanBranchName(item.branch).toLowerCase()}`
    const key = `${item.hostId}::${wsKey}`
    let group = map.get(key)
    if (!group) {
      group = {
        key,
        hostId: item.hostId,
        hostName: item.hostName,
        project: loc.primary,
        secondary: loc.secondary,
        isBot: loc.isBot,
        isTodo: loc.isTodo,
        decisionCount: 0,
        reviewCount: 0,
        todoCount: 0,
        workingCount: 0,
        items: []
      }
      map.set(key, group)
    }
    group.items.push(item)
    if (item.bucket === 'decision') group.decisionCount += 1
    else if (item.bucket === 'review') group.reviewCount += 1
    else if (item.bucket === 'todo') group.todoCount += 1
    else if (item.bucket === 'working') group.workingCount += 1
  }

  return Array.from(map.values()).sort((a, b) => {
    if (a.decisionCount !== b.decisionCount) return b.decisionCount - a.decisionCount
    if (a.reviewCount !== b.reviewCount) return b.reviewCount - a.reviewCount
    if (a.todoCount !== b.todoCount) return b.todoCount - a.todoCount
    if (a.isBot !== b.isBot) return a.isBot ? 1 : -1
    const p = a.project.localeCompare(b.project, 'zh-CN')
    if (p !== 0) return p
    return a.secondary.localeCompare(b.secondary, 'zh-CN')
  })
}

export function bucketMeta(bucket: InboxBucket): {
  title: string
  tone: 'danger' | 'warning' | 'accent' | 'neutral' | 'success'
  shortLabel: string
} {
  switch (bucket) {
    case 'decision':
      return { title: '🔴 待拍板', tone: 'danger', shortLabel: '待拍板' }
    case 'review':
      return { title: '🟡 待验收', tone: 'warning', shortLabel: '待验收' }
    case 'todo':
      return { title: '📌 我的待办', tone: 'accent', shortLabel: '待办' }
    case 'working':
      return { title: '🔵 进行中', tone: 'neutral', shortLabel: '运行中' }
    case 'archived':
      return { title: '✅ 已完成', tone: 'success', shortLabel: '已完成' }
  }
}
