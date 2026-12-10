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

  // Toggle pin sidebar
  const unpinned = await worker.request('inbox.setPinSidebar', { pinned: false })
  assert.equal(unpinned.pinSidebar, false)

  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
})

test('inbox.open resolves listed workspace identity key and calls workspace.open', async () => {
  const { mockHost } = await import('orca/testing')
  const openedIds: string[] = []
  const host = mockHost({
    results: {
      'workspace.list': {
        workspaces: [
          {
            id: 'identity:wt2:local:real-uuid',
            kind: 'worktree',
            name: 'demo-app',
            project: 'demo-app',
            projectId: 'repo-1',
            path: '/work/demo-app',
            branch: 'main',
            hostId: 'local'
          }
        ],
        truncated: false
      },
      'workspace.open': (params: { workspaceId: string }) => {
        openedIds.push(params.workspaceId)
        return { opened: true }
      }
    }
  })

  const bundle = makeMockBundle()
  bundle.workspaces[0]!.identityKey = 'wt2:local:real-uuid'
  bundle.workspaces[0]!.path = '/work/demo-app'

  const mod = {
    default: createWorkerActivator({
      discover: async () => bundle,
      openSidebar: async () => {},
      now: () => now,
      disableBackgroundTimers: true
    })
  }

  const worker = await mountWorker(mod, { host })
  await worker.request('inbox.snapshot', { refresh: true })
  const res = await worker.request('inbox.open', { itemId: 'ws-agent:local:s1' })
  assert.equal(res.ok, true)
  assert.deepEqual(openedIds, ['identity:wt2:local:real-uuid'])
  // Opening a default review item auto-archives it
  assert.equal(res.snapshot?.counts.review, 0)
  assert.equal(res.snapshot?.counts.archived, 1)
  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
})

test('pinSidebar follows workspace switches even when workspaceId is omitted (e.g. Bot / folder workspace)', async () => {
  let openCalls = 0
  let clock = now
  const mod = {
    default: createWorkerActivator({
      discover: async () => makeMockBundle(),
      openSidebar: async () => {
        openCalls += 1
        return { ok: true }
      },
      now: () => clock,
      disableBackgroundTimers: true
    })
  }
  const worker = await mountWorker(mod)

  // Initial context seeds lastContextSig without opening
  await worker.emit('workspace.changed', {
    context: { displayName: 'ProjectA', branch: 'main', terminals: [] }
  })
  assert.equal(openCalls, 0)

  // Switch to another workspace/Bot without workspaceId -> triggers pin follow!
  clock += 1000
  await worker.emit('workspace.changed', {
    context: { displayName: 'IntakeBot', branch: '', terminals: [] }
  })
  assert.equal(openCalls, 1)

  // Turning pin off stops following
  await worker.request('inbox.setPinSidebar', { pinned: false })
  clock += 1000
  await worker.emit('workspace.changed', {
    context: { displayName: 'ProjectB', branch: 'dev', terminals: [] }
  })
  assert.equal(openCalls, 1)

  await worker.deactivate()
})

test('inbox.open matches folder workspaces (project=null) and cross-host paired runtime workspaces by identity UUID suffix', async () => {
  const { mockHost } = await import('orca/testing')
  const openedIds: string[] = []
  const host = mockHost({
    results: {
      'workspace.list': {
        workspaces: [
          {
            id: 'folder:work-uuid-1',
            kind: 'folder',
            name: 'Work',
            project: null,
            projectId: null,
            path: '/Users/me/Work',
            branch: null,
            hostId: null
          },
          {
            id: 'identity:wt2:runtime:rt-linux-99:ff-uuid-1234',
            kind: 'worktree',
            name: 'FollowFlow',
            project: 'FollowFlow',
            projectId: 'repo-ff',
            path: '/home/linux/Projects/FollowFlow',
            branch: 'main',
            hostId: 'runtime:rt-linux-99'
          }
        ],
        truncated: false
      },
      'workspace.open': (params: { workspaceId: string }) => {
        openedIds.push(params.workspaceId)
        return { opened: true }
      }
    }
  })

  const bundle: RawDiscoveryBundle = {
    hosts: [
      { id: 'local', name: 'Mac', kind: 'local', status: 'online' },
      { id: 'env:linux-box', name: 'Linux', kind: 'environment', status: 'online', environmentSelector: 'linux-box' }
    ],
    workspaces: [
      {
        workspaceId: 'folder:other-or-stale',
        hostId: 'local',
        hostName: 'Mac',
        repo: 'Work',
        displayName: 'Work',
        branch: null,
        unread: true,
        lastActivityAt: now - 30_000,
        botName: null,
        botHome: false,
        agents: [
          {
            paneKey: 'p-work',
            orcaSessionId: 's-work',
            terminalId: null,
            parentPaneKey: null,
            state: 'done',
            agentType: 'antigravity',
            sessionKind: 'chat',
            title: 'Folder Task',
            prompt: 'check',
            lastAssistantMessage: 'done',
            updatedAt: now - 30_000,
            stateStartedAt: now - 30_000
          }
        ]
      },
      {
        workspaceId: 'repo-ff::/home/linux/Projects/FollowFlow',
        identityKey: 'wt2:local:ff-uuid-1234',
        path: '/home/linux/Projects/FollowFlow',
        hostId: 'env:linux-box',
        hostName: 'Linux',
        environmentSelector: 'linux-box',
        remoteRuntimeId: 'rt-linux-99',
        repo: 'FollowFlow',
        displayName: 'FollowFlow',
        branch: 'main',
        unread: true,
        lastActivityAt: now - 20_000,
        botName: null,
        botHome: false,
        agents: [
          {
            paneKey: 'p-ff',
            orcaSessionId: 's-ff',
            terminalId: null,
            parentPaneKey: null,
            state: 'done',
            agentType: 'claude',
            sessionKind: 'chat',
            title: 'Remote FollowFlow Task',
            prompt: 'run',
            lastAssistantMessage: 'ok',
            updatedAt: now - 20_000,
            stateStartedAt: now - 20_000
          }
        ]
      }
    ],
    botChats: [],
    botDecisions: []
  }

  const mod = {
    default: createWorkerActivator({
      discover: async () => bundle,
      openSidebar: async () => {},
      now: () => now,
      disableBackgroundTimers: true
    })
  }
  const worker = await mountWorker(mod, { host })
  await worker.request('inbox.snapshot', { refresh: true })

  const r1 = await worker.request('inbox.open', { itemId: 'ws-agent:local:s-work' })
  assert.equal(r1.ok, true)
  const r2 = await worker.request('inbox.open', { itemId: 'ws-agent:env:linux-box:s-ff' })
  assert.equal(r2.ok, true)
  assert.deepEqual(openedIds, ['folder:work-uuid-1', 'identity:wt2:runtime:rt-linux-99:ff-uuid-1234'])
  await worker.deactivate()
})

test('inbox.open does NOT falsely succeed or archive when a paired remote workspace is missing from workspace.list', async () => {
  const { mockHost } = await import('orca/testing')
  const host = mockHost({
    results: {
      'workspace.list': {
        workspaces: [
          {
            id: 'identity:wt2:local:only-local',
            kind: 'worktree',
            name: 'local-app',
            project: 'local-app',
            projectId: 'r1',
            path: '/Users/me/local-app',
            branch: 'main',
            hostId: 'local'
          }
        ],
        truncated: false
      }
    }
  })

  const bundle: RawDiscoveryBundle = {
    hosts: [
      { id: 'local', name: 'Mac', kind: 'local', status: 'online' },
      { id: 'env:linux-box', name: 'Linux', kind: 'environment', status: 'online', environmentSelector: 'linux-box' }
    ],
    workspaces: [],
    botChats: [
      {
        hostId: 'env:linux-box',
        hostName: 'Linux',
        environmentSelector: 'linux-box',
        remoteRuntimeId: 'rt-linux-99',
        botId: 'b1',
        botName: 'RemoteBot',
        botPaused: false,
        chatId: 'c1',
        title: 'Home',
        home: true,
        closed: false,
        lastActivityAt: now - 10_000,
        lastAsked: 'hi',
        lastSaid: 'hello'
      }
    ],
    botDecisions: []
  }

  const mod = {
    default: createWorkerActivator({
      discover: async () => bundle,
      openBotChat: async () => ({ ok: true, result: { focused: false } }),
      activateWorktree: async () => ({ ok: true }),
      openSidebar: async () => {},
      now: () => now,
      disableBackgroundTimers: true
    })
  }
  const worker = await mountWorker(mod, { host })
  await worker.request('inbox.snapshot', { refresh: true })

  const res = await worker.request('inbox.open', { itemId: 'bot-chat:env:linux-box:RemoteBot:c1' })
  assert.equal(res.ok, false)
  const after = await worker.request('inbox.snapshot', { refresh: false })
  assert.equal(after.counts.review, 1)
  await worker.deactivate()
})
