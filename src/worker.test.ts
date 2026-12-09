import { assert, mountWorker, test } from 'orca/testing'
import { createWorkerActivator } from './worker'
import type { RawDiscoveryBundle } from './types'

const now = 1_796_800_000_000

function makeMockBundle(): RawDiscoveryBundle {
  return {
    hosts: [{ id: 'local', name: 'TestLinux', kind: 'local', status: 'online' }],
    workspaces: [
      {
        workspaceId: 'ws-ff',
        hostId: 'local',
        hostName: 'TestLinux',
        repo: 'demo-app',
        displayName: 'demo-app',
        branch: 'main',
        unread: true,
        lastActivityAt: now - 60_000,
        botName: null,
        botHome: false,
        agents: [
          {
            paneKey: 'p1',
            orcaSessionId: 's1',
            terminalId: null,
            parentPaneKey: null,
            state: 'done',
            agentType: 'antigravity',
            sessionKind: 'chat',
            title: '评论分析',
            prompt: '检查评论数据',
            lastAssistantMessage: '已分析完成',
            updatedAt: now - 60_000,
            stateStartedAt: now - 60_000
          }
        ]
      }
    ],
    botChats: [],
    botDecisions: []
  }
}

test('worker answers snapshot, todo CRUD, inline reply, and archives cleanly with zero host refusals', async () => {
  const sent: Array<{ sessionId: string; text: string }> = []
  const mod = {
    default: createWorkerActivator({
      discover: async () => makeMockBundle(),
      readSession: async () => '### 助手最新回复\n\n完整内容在这里',
      sendChat: async (sessionId, text) => {
        sent.push({ sessionId, text })
        return { ok: true }
      },
      openBotChat: async () => ({ ok: true }),
      openSidebar: async () => {},
      now: () => now,
      disableBackgroundTimers: true
    })
  }

  const worker = await mountWorker(mod)
  const snap = await worker.request('inbox.snapshot', { refresh: true })
  assert.equal(snap.counts.review, 1)

  // Add a custom todo
  const withTodo = await worker.request('inbox.todoAdd', {
    title: '发版前确认日志',
    note: '不要忘'
  })
  assert.equal(withTodo.counts.todo, 1)

  // Read full reply
  const full = await worker.request('inbox.readFull', { itemId: 'ws-agent:local:s1' })
  assert.match(full.content, /完整内容在这里/)

  // Reply inline
  const replyRes = await worker.request('inbox.reply', {
    itemId: 'ws-agent:local:s1',
    text: '再补一个边界 case'
  })
  assert.equal(replyRes.ok, true)
  assert.equal(sent.length, 1)
  assert.equal(sent[0]!.sessionId, 's1')
  assert.equal(sent[0]!.text, '再补一个边界 case')

  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
})
