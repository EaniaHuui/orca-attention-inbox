import { assert, test } from 'orca/testing'
import {
  cleanBranchName,
  compactMarkdownPreview,
  computeSmartHeadline,
  filterInboxItems,
  formatAgentBadge,
  formatWorkspaceLocation,
  groupItemsByOwner
} from './panel-helpers'
import type { InboxItem } from './types'

function makeItem(overrides: Partial<InboxItem>): InboxItem {
  return {
    id: 'ws-agent:local:s1',
    sourceKind: 'workspace-agent',
    bucket: 'review',
    hostId: 'local',
    hostName: 'MacBook-Pro',
    project: 'demo-app',
    worktreeName: 'feat-ui',
    branch: 'feat/ui',
    workspaceId: 'ws-1',
    botName: null,
    botChatId: null,
    botItemUid: null,
    botItemNumber: null,
    orcaSessionId: 's1',
    paneKey: 'p1',
    terminalId: null,
    sessionKind: 'chat',
    agentType: 'claude',
    title: 'Home',
    lastAsked: '生成今天的每日情报早报',
    lastSaid: '### 早报摘要\n- 新增 **3 项** 变更\n- `build` 全部通过',
    note: '',
    rawState: 'done',
    unreadInOrca: true,
    strictReview: false,
    lastActivityAt: 1000,
    enteredBucketAt: 1000,
    snoozedUntil: null,
    escalated: false,
    reminderDue: false,
    subagents: [],
    activeSubagentCount: 0,
    ...overrides
  }
}

test('computeSmartHeadline replaces generic Home / bot titles with meaningful prompt headline', () => {
  const generic = computeSmartHeadline(makeItem({ title: 'Home', lastAsked: '帮我分析一下周报偏差' }))
  assert.equal(generic.headline, '帮我分析一下周报偏差')
  assert.equal(generic.usedAskedAsHeadline, true)

  const named = computeSmartHeadline(makeItem({ title: 'MCP 评论洞察扩展' }))
  assert.equal(named.headline, 'MCP 评论洞察扩展')
  assert.equal(named.usedAskedAsHeadline, false)
})

test('compactMarkdownPreview preserves headings and bullets while bounding length', () => {
  const md = compactMarkdownPreview('# 标题\n- 第一条\n- 第二条\n- 第三条\n- 第四条\n- 第五条', 3, 200)
  assert.match(md, /# 标题/)
  assert.match(md, /- 第二条/)
  assert.match(md, /…$/)
})

test('filterInboxItems and groupItemsByOwner filter by source/host and group cleanly', () => {
  const items = [
    makeItem({ id: '1', sourceKind: 'workspace-agent', project: 'app-a', hostId: 'local' }),
    makeItem({
      id: '2',
      sourceKind: 'bot-chat',
      project: 'Bot · IntakeBot',
      botName: 'IntakeBot',
      hostId: 'env:linux-1',
      hostName: 'remote-linux'
    })
  ]

  assert.equal(filterInboxItems(items, { query: '', source: 'bots', hostId: 'all' }).length, 1)
  assert.equal(filterInboxItems(items, { query: '', source: 'all', hostId: 'env:linux-1' }).length, 1)
  assert.equal(groupItemsByOwner(items).length, 2)
})

test('formatWorkspaceLocation deduplicates case-only worktree names, strips refs/heads, and splits multi-worktree groups', () => {
  assert.equal(cleanBranchName('refs/heads/main'), 'main')
  assert.equal(formatAgentBadge('antigravity'), 'AGY')
  assert.equal(formatAgentBadge('claude'), 'Claude')

  const sameCase = formatWorkspaceLocation(
    makeItem({ project: 'document', worktreeName: 'Document', branch: 'refs/heads/main' })
  )
  assert.equal(sameCase.primary, 'document')
  assert.equal(sameCase.secondary, 'main')

  const distinctWt = formatWorkspaceLocation(
    makeItem({ project: 'orca', worktreeName: 'feat-ui', branch: 'refs/heads/feat/ui' })
  )
  assert.equal(distinctWt.primary, 'orca')
  assert.equal(distinctWt.secondary, 'feat-ui')

  const groups = groupItemsByOwner([
    makeItem({ id: 'a', project: 'orca', worktreeName: 'orca', branch: 'refs/heads/main' }),
    makeItem({ id: 'b', project: 'orca', worktreeName: 'feat-ui', branch: 'refs/heads/feat/ui' })
  ])
  assert.equal(groups.length, 2)
})
