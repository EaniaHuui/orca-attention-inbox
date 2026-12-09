import type { InboxSnapshot } from './types'

export interface DecisionAnswerInput {
  prompt: string
  selected: string[]
}

declare module 'orca' {
  interface PluginRequests {
    'inbox.snapshot': {
      input?: { refresh?: boolean }
      output: InboxSnapshot
    }
    'inbox.open': {
      input: { itemId: string }
      output: { ok: boolean; message?: string }
    }
    'inbox.readFull': {
      input: { itemId: string }
      output: { content: string; source: string }
    }
    'inbox.reply': {
      input: { itemId: string; text: string }
      output: { ok: boolean; message?: string; snapshot?: InboxSnapshot }
    }
    'inbox.decide': {
      input: {
        itemId: string
        answers: DecisionAnswerInput[]
        comment?: string
      }
      output: { ok: boolean; message?: string; snapshot?: InboxSnapshot }
    }
    'inbox.setState': {
      input: {
        itemId: string
        action: 'archive' | 'review' | 'todo' | 'snooze' | 'unsnooze'
        snoozeUntil?: number
        note?: string
      }
      output: InboxSnapshot
    }
    'inbox.setNote': {
      input: { itemId: string; note: string }
      output: InboxSnapshot
    }
    'inbox.todoAdd': {
      input: {
        title: string
        note?: string
        hostId?: string
        hostName?: string
        project?: string
        workspaceId?: string | null
        botName?: string | null
        remindAt?: number | null
      }
      output: InboxSnapshot
    }
    'inbox.todoToggle': {
      input: { todoId: string; done: boolean }
      output: InboxSnapshot
    }
    'inbox.todoDelete': {
      input: { todoId: string }
      output: InboxSnapshot
    }
    'inbox.setPinSidebar': {
      input: { pinned: boolean }
      output: InboxSnapshot
    }
    'inbox.openWebWindow': {
      input?: Record<string, never>
      output: { ok: boolean; url: string | null; message?: string }
    }
  }

  interface PluginPanelEvents {
    'inbox.updated': InboxSnapshot
  }
}

export {}
