import { assert, test } from 'orca/testing'
import {
  applyItemNote,
  applyUserAction,
  createEmptyPersistedState,
  DEFAULT_SETTINGS,
  formatDecisionReplyText,
  formatStatusBar,
  reconcileInbox
} from './state-engine'
import type { RawDiscoveryBundle } from './types'

const HOUR = 60 * 60 * 1000
const MIN = 60 * 1000

function sampleBundle(now: number): RawDiscoveryBundle {
  return {
    hosts: [
      { id: 'local', name: 'MainLinux', kind: 'local', status: 'online' },
      { id: 'ssh:remote-1', name: 'gpu-box', kind: 'ssh', status: 'offline' }
    ],
    workspaces: [
      {
        workspaceId: 'ws-1',
        hostId: 'local',
        hostName: 'MainLinux',
        repo: 'demo-app',
        displayName: 'feat-mcp',
        branch: 'feat/mcp',
        unread: true,
        lastActivityAt: now - 5 * MIN,
        botName: null,
        botHome: false,
        agents: [
          {
            paneKey: 'pane-main',
            orcaSessionId: 'sess-main',
            terminalId: null,
            parentPaneKey: null,
            state: 'done',
            agentType: 'claude',
            sessionKind: 'chat',
            title: 'MCP 洞察扩展',
            prompt: '增加评论聚类过滤',
            lastAssistantMessage: '已完成接口实现并通过单测。',
            updatedAt: now - 5 * MIN,
            stateStartedAt: now - 5 * MIN
          },
          {
            paneKey: 'pane-sub-done',
            orcaSessionId: 'sess-sub-done',
            terminalId: null,
            parentPaneKey: 'pane-main',
            state: 'done',
            agentType: 'claude',
            sessionKind: 'chat',
            title: '子任务-单测',
            prompt: '跑单测',
            lastAssistantMessage: '10/10 通过',
            updatedAt: now - 6 * MIN,
            stateStartedAt: now - 6 * MIN
          },
          {
            paneKey: 'pane-sub-blocked',
            orcaSessionId: 'sess-sub-blocked',
            terminalId: 'term-sub',
            parentPaneKey: 'pane-main',
            state: 'blocked',
            agentType: 'codex',
            sessionKind: 'terminal',
            title: '子任务-需授权',
            prompt: '运行迁移',
            lastAssistantMessage: '等待批准写入数据库',
            updatedAt: now - 35 * MIN,
            stateStartedAt: now - 35 * MIN
          }
        ]
      },
      {
        workspaceId: 'ws-old',
        hostId: 'local',
        hostName: 'MainLinux',
        repo: 'OldRepo',
        displayName: 'main',
        branch: 'main',
        unread: false,
        lastActivityAt: now - 48 * HOUR,
        botName: null,
        botHome: false,
        agents: [
          {
            paneKey: 'pane-old',
            orcaSessionId: 'sess-old',
            terminalId: null,
            parentPaneKey: null,
            state: 'done',
            agentType: 'claude',
            sessionKind: 'chat',
            title: '两天前的历史会话',
            prompt: '旧问题',
            lastAssistantMessage: '旧回答',
            updatedAt: now - 48 * HOUR,
            stateStartedAt: now - 48 * HOUR
          }
        ]
      }
    ],
    botChats: [
      {
        hostId: 'local',
        hostName: 'MainLinux',
        botId: 'b-strategy',
        botName: 'StrategyBot',
        botPaused: false,
        chatId: 'chat-dk-1',
        title: '每周复盘简报',
        home: false,
        closed: false,
        lastActivityAt: now - 10 * MIN,
        lastAsked: '生成本周复盘',
        lastSaid: '已输出 3 条方向偏差。'
      }
    ],
    botDecisions: [
      {
        hostId: 'local',
        hostName: 'MainLinux',
        botId: 'b-strategy',
        botName: 'StrategyBot',
        uid: 'item-uid-1',
        number: 7,
        title: '选题确认',
        status: 'needs_you',
        chatId: 'chat-dk-1',
        chatTitle: '每周复盘简报',
        eventId: 'e7',
        questionText: '选 A 还是 B？',
        questionContext: null,
        questions: [
          {
            prompt: '选哪个方向？',
            options: [{ label: '方案A', recommended: true }, { label: '方案B' }]
          }
        ],
        snoozedUntil: null,
        updatedAt: now - 2 * MIN
      }
    ]
  }
}

test('cold start keeps unread/24h in review, archives stale >24h, collapses done subagents, and bubbles blocked subagents with escalation', () => {
  const now = 1_796_800_000_000
  const res = reconcileInbox({
    raw: sampleBundle(now),
    prevPersisted: createEmptyPersistedState(),
    settings: DEFAULT_SETTINGS,
    focusedWorkspace: null,
    now
  })

  const byId = new Map(res.snapshot.items.map((i) => [i.id, i]))

  // Main session is in review with 2 collapsed subagents
  const main = byId.get('ws-agent:local:sess-main')!
  assert.equal(main.bucket, 'review')
  assert.equal(main.subagents.length, 2)

  // Done subagent is NOT listed as a separate top-level card
  assert.equal(byId.get('subagent:local:sess-sub-done'), undefined)

  // Blocked subagent DOES bubble into decision and is escalated (>30m)
  const blockedSub = byId.get('subagent:local:sess-sub-blocked')!
  assert.equal(blockedSub.bucket, 'decision')
  assert.equal(blockedSub.isBubbledSubagent, true)
  assert.equal(blockedSub.escalated, true)

  // Bot decision enters decision
  const botDec = byId.get('bot-decision:local:item-uid-1')!
  assert.equal(botDec.bucket, 'decision')
  assert.equal(botDec.escalated, false)

  // Stale (>24h, not unread) session is quietly archived on cold start
  const stale = byId.get('ws-agent:local:sess-old')!
  assert.equal(stale.bucket, 'archived')

  // Status bar reflects danger because of escalated decision
  const bar = formatStatusBar(res.snapshot.counts)
  assert.equal(bar.tone, 'danger')
  assert.match(bar.text, /拍板 2/)
  assert.match(bar.text, /待验 2/)
})

test('default review auto-archives when Orca clears unread, while strictReview stays locked until explicit archive', () => {
  const now = 1_796_800_000_000
  const raw = sampleBundle(now)
  const first = reconcileInbox({
    raw,
    prevPersisted: createEmptyPersistedState(),
    settings: DEFAULT_SETTINGS,
    focusedWorkspace: null,
    now
  })

  const mainItem = first.snapshot.items.find((i) => i.id === 'ws-agent:local:sess-main')!
  assert.equal(mainItem.bucket, 'review')
  assert.equal(mainItem.strictReview, false)

  // Lock it as strictReview -> opening (unread becoming false) does NOT clear it
  const locked = applyUserAction(
    first.persisted,
    mainItem,
    { itemId: mainItem.id, action: 'lock' },
    now + MIN
  )
  raw.workspaces[0]!.unread = false
  const afterLockedGlance = reconcileInbox({
    raw,
    prevPersisted: locked,
    settings: DEFAULT_SETTINGS,
    focusedWorkspace: null,
    now: now + 2 * MIN
  })
  const stillLocked = afterLockedGlance.snapshot.items.find((i) => i.id === mainItem.id)!
  assert.equal(stillLocked.bucket, 'review')
  assert.equal(stillLocked.strictReview, true)

  // Explicit archive clears it
  const archivedState = applyUserAction(
    afterLockedGlance.persisted,
    stillLocked,
    { itemId: mainItem.id, action: 'archive' },
    now + 3 * MIN
  )
  const afterArchive = reconcileInbox({
    raw,
    prevPersisted: archivedState,
    settings: DEFAULT_SETTINGS,
    focusedWorkspace: null,
    now: now + 4 * MIN
  })
  assert.equal(
    afterArchive.snapshot.items.find((i) => i.id === mainItem.id)!.bucket,
    'archived'
  )

  // A new turn finishes later with unread=true -> re-enters default review, then unread->false auto-archives it!
  raw.workspaces[0]!.unread = true
  raw.workspaces[0]!.agents[0]!.updatedAt = now + 10 * MIN
  const afterNewTurn = reconcileInbox({
    raw,
    prevPersisted: afterArchive.persisted,
    settings: DEFAULT_SETTINGS,
    focusedWorkspace: null,
    now: now + 10 * MIN
  })
  assert.equal(
    afterNewTurn.snapshot.items.find((i) => i.id === mainItem.id)!.bucket,
    'review'
  )

  raw.workspaces[0]!.unread = false
  const afterNormalVisit = reconcileInbox({
    raw,
    prevPersisted: afterNewTurn.persisted,
    settings: DEFAULT_SETTINGS,
    focusedWorkspace: null,
    now: now + 11 * MIN
  })
  assert.equal(
    afterNormalVisit.snapshot.items.find((i) => i.id === mainItem.id)!.bucket,
    'archived'
  )
})

test('snooze parks item in todo and wakes with reminder notification when due', () => {
  const now = 1_796_800_000_000
  const raw = sampleBundle(now)
  const first = reconcileInbox({
    raw,
    prevPersisted: createEmptyPersistedState(),
    settings: DEFAULT_SETTINGS,
    focusedWorkspace: null,
    now
  })

  const item = first.snapshot.items.find((i) => i.id === 'bot-chat:local:StrategyBot:chat-dk-1')!
  const withNote = applyItemNote(first.persisted, item.id, '明天发版前再看', now + 1000)
  const snoozed = applyUserAction(
    withNote,
    item,
    { itemId: item.id, action: 'snooze', snoozeUntil: now + 30 * MIN },
    now + 2000
  )

  const duringSnooze = reconcileInbox({
    raw,
    prevPersisted: snoozed,
    settings: DEFAULT_SETTINGS,
    focusedWorkspace: null,
    now: now + 10 * MIN
  })
  const parked = duringSnooze.snapshot.items.find((i) => i.id === item.id)!
  assert.equal(parked.bucket, 'todo')
  assert.equal(parked.note, '明天发版前再看')

  // After deadline expires -> wakes back into review with reminder notification
  const afterDue = reconcileInbox({
    raw,
    prevPersisted: duringSnooze.persisted,
    settings: DEFAULT_SETTINGS,
    focusedWorkspace: null,
    now: now + 31 * MIN
  })
  const woke = afterDue.snapshot.items.find((i) => i.id === item.id)!
  assert.equal(woke.bucket, 'review')
  assert.equal(woke.reminderDue, true)
  assert.equal(afterDue.notifications.some((n) => n.kind === 'reminder'), true)
})

test('formatDecisionReplyText formats answers and optional comment cleanly', () => {
  const text = formatDecisionReplyText(
    [
      { prompt: '选哪个方案？', selected: ['方案A'] },
      { prompt: '检查项', selected: ['单测', '文档'] }
    ],
    '尽快推进'
  )
  assert.equal(text, '选哪个方案？ → 方案A\n检查项 → 单测、文档\n尽快推进')
})
