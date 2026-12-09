import { afterEach, assert, mockHost, mount, test, type TestPanel } from 'orca/testing'
import * as panelModule from './panel'
import type { InboxSnapshot } from './types'

let panel: TestPanel | undefined
afterEach(() => panel?.unmount())

function makeBusySnapshot(): InboxSnapshot {
  const now = Date.now()
  return {
    updatedAt: now,
    syncing: false,
    lastError: null,
    escalationMinutes: 30,
    pinSidebar: true,
    webUrl: 'http://127.0.0.1:47890',
    focusedWorkspace: {
      workspaceId: 'ws-demo-app',
      displayName: 'demo-app',
      branch: 'feat/mcp-insights',
      project: 'demo-app',
      botName: null,
      hostId: 'local',
      hostName: 'MacBook-Pro'
    },
    hosts: [
      { id: 'local', name: 'MacBook-Pro', kind: 'local', status: 'online' },
      { id: 'ssh:server-1', name: 'dev@remote-linux', kind: 'ssh', status: 'offline' }
    ],
    counts: {
      decision: 2,
      review: 1,
      todo: 1,
      working: 1,
      archived: 0,
      escalated: 1,
      due: 0
    },
    items: [
      {
        id: 'bot-decision:local:item-1',
        sourceKind: 'bot-decision',
        bucket: 'decision',
        hostId: 'local',
        hostName: 'MacBook-Pro',
        project: 'Bot · StrategyBot',
        worktreeName: null,
        branch: null,
        workspaceId: 'folder:bot-strategy',
        botName: 'StrategyBot',
        botChatId: 'chat-strategy-1',
        botItemUid: 'item-1',
        botItemNumber: 12,
        orcaSessionId: 'chat-strategy-1',
        paneKey: null,
        terminalId: null,
        sessionKind: 'bot-item',
        agentType: 'bot',
        title: '#12 本周复盘简报发布方向确认',
        lastAsked: '对话：每周复盘简报 run 1',
        lastSaid: '已汇总 3 个偏差点，请确认本周优先发哪一篇',
        note: '',
        rawState: 'blocked',
        unreadInOrca: true,
        lastActivityAt: now - 45 * 60 * 1000,
        enteredBucketAt: now - 45 * 60 * 1000,
        snoozedUntil: null,
        escalated: true,
        reminderDue: false,
        decisionEventId: 'e12',
        decisionContext: '已准备好两版方向',
        decisionQuestions: [
          {
            prompt: '本周优先推进哪个选题？',
            options: [
              { label: '深度拆解 AI 工作流复盘', detail: '互动率最高', recommended: true },
              { label: '产品功能更新日志' }
            ]
          }
        ],
        subagents: [],
        activeSubagentCount: 0
      },
      {
        id: 'ws-agent:local:sess-blocked',
        sourceKind: 'workspace-agent',
        bucket: 'decision',
        hostId: 'local',
        hostName: 'MacBook-Pro',
        project: 'demo-app',
        worktreeName: 'mcp-insights',
        branch: 'feat/mcp-insights',
        workspaceId: 'ws-demo-app',
        botName: null,
        botChatId: null,
        botItemUid: null,
        botItemNumber: null,
        orcaSessionId: 'sess-blocked',
        paneKey: 'pane-1',
        terminalId: 'term-1',
        sessionKind: 'chat',
        agentType: 'antigravity',
        title: 'MCP 评论洞察接口扩展',
        lastAsked: '把页面上的评论聚类筛选也暴露到 MCP 工具里',
        lastSaid: '需要你确认是否修改参数格式',
        note: '',
        rawState: 'waiting',
        unreadInOrca: true,
        lastActivityAt: now - 8 * 60 * 1000,
        enteredBucketAt: now - 8 * 60 * 1000,
        snoozedUntil: null,
        escalated: false,
        reminderDue: false,
        subagents: [],
        activeSubagentCount: 0
      },
      {
        id: 'bot-chat:local:IntakeBot:sess-ci',
        sourceKind: 'bot-chat',
        bucket: 'review',
        hostId: 'local',
        hostName: 'MacBook-Pro',
        project: 'Bot · IntakeBot',
        worktreeName: null,
        branch: null,
        workspaceId: 'folder:ci',
        botName: 'IntakeBot',
        botChatId: 'sess-ci',
        botItemUid: null,
        botItemNumber: null,
        orcaSessionId: 'sess-ci',
        paneKey: 'pane-ci',
        terminalId: null,
        sessionKind: 'chat',
        agentType: 'antigravity',
        title: 'IntakeBot',
        lastAsked: '不要固定2分钟，是2分钟左右，模拟人类浏览',
        lastSaid: '补采完成 ✅ 共 998 条公开推文。',
        note: '抽检最后 10 条',
        rawState: 'done',
        unreadInOrca: true,
        lastActivityAt: now - 15 * 60 * 1000,
        enteredBucketAt: now - 15 * 60 * 1000,
        snoozedUntil: null,
        escalated: false,
        reminderDue: false,
        subagents: [{ id: 'sub-1', title: 'fxtwitter 批量补全', agentType: 'claude', state: 'done' }],
        activeSubagentCount: 0
      },
      {
        id: 'todo:todo-1',
        sourceKind: 'custom-todo',
        bucket: 'todo',
        hostId: 'local',
        hostName: 'MacBook-Pro',
        project: 'demo-app',
        worktreeName: null,
        branch: null,
        workspaceId: 'ws-demo-app',
        botName: null,
        botChatId: null,
        botItemUid: null,
        botItemNumber: null,
        orcaSessionId: null,
        paneKey: null,
        terminalId: null,
        sessionKind: 'todo',
        agentType: null,
        title: '给 demo-app 补回归用例',
        lastAsked: '',
        lastSaid: '',
        note: '等 MCP 改造合完',
        rawState: 'idle',
        unreadInOrca: false,
        lastActivityAt: now - 60 * 60 * 1000,
        enteredBucketAt: now - 60 * 60 * 1000,
        snoozedUntil: now + 90 * 60 * 1000,
        escalated: false,
        reminderDue: false,
        subagents: [],
        activeSubagentCount: 0,
        todoDone: false
      }
    ]
  }
}

test('renders busy inbox queue, submits Bot decision, and adds a custom todo', async () => {
  const snap = makeBusySnapshot()
  let addedTitle = ''
  let decidedItem = ''

  const host = mockHost({
    requests: {
      'inbox.snapshot': () => snap,
      'inbox.readFull': () => ({
        content: '### 助手最新回复\n\n这是完整内容。',
        source: 'session'
      }),
      'inbox.decide': (input: unknown) => {
        decidedItem = (input as { itemId: string }).itemId
        return { ok: true, snapshot: snap }
      },
      'inbox.todoAdd': (input: unknown) => {
        addedTitle = (input as { title: string }).title
        return snap
      },
      'inbox.setPinSidebar': (input: unknown) => ({
        ...snap,
        pinSidebar: (input as { pinned: boolean }).pinned
      }),
      'inbox.openWebWindow': () => ({
        ok: true,
        url: 'http://127.0.0.1:47890'
      })
    }
  })

  panel = await mount(panelModule, { host })

  assert.ok(panel.find({ text: /待拍板（2）/ }))
  assert.ok(panel.find({ text: /待验收（1）/ }))
  assert.ok(panel.find({ text: /MCP 评论洞察接口扩展/ }))
  assert.ok(panel.find({ text: /本周复盘简报发布方向确认/ }))
  // Generic Bot title "IntakeBot" is upgraded to smart headline from lastAsked
  assert.ok(panel.find({ text: /不要固定2分钟/ }))

  // Submit recommended Bot decision directly in place
  await panel.press({ role: 'button', text: '一键批复' })
  assert.deepEqual(panel.errors, [])
  assert.deepEqual(panel.refusals, [])
  assert.equal(decidedItem, 'bot-decision:local:item-1')

  // Toggle pin sidebar button
  await panel.press({ role: 'button', text: '📌 已钉住' })
  assert.ok(panel.find({ role: 'button', text: '📌 钉住' }))

  // Open add-todo drawer via icon button and submit a new todo
  await panel.press({ label: '记待办' })
  await panel.type({ label: '待办内容' }, '记得看服务器日志', { submit: true })
  assert.equal(addedTitle, '记得看服务器日志')

  assert.deepEqual(panel.errors, [])
  assert.deepEqual(panel.refusals, [])
})
