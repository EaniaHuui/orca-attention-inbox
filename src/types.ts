export type InboxBucket = 'decision' | 'review' | 'todo' | 'working' | 'archived'

export type InboxSourceKind = 'workspace-agent' | 'bot-chat' | 'bot-decision' | 'custom-todo'

export type AgentRunState = 'working' | 'blocked' | 'waiting' | 'done' | 'idle'

export type HostStatus = 'online' | 'offline'

export interface HostInfo {
  id: string
  name: string
  kind: 'local' | 'ssh' | 'environment'
  status: HostStatus
  environmentSelector?: string
}

export interface DecisionOption {
  label: string
  detail?: string
  recommended?: boolean
}

export interface DecisionQuestion {
  prompt: string
  options: DecisionOption[]
  multi?: boolean
}

export interface SubagentSummary {
  id: string
  title: string
  agentType: string
  state: AgentRunState
}

export interface InboxItem {
  id: string
  sourceKind: InboxSourceKind
  bucket: InboxBucket
  /** Machine / host display info */
  hostId: string
  hostName: string
  hostOffline?: boolean
  environmentSelector?: string
  remoteRuntimeId?: string | null
  /** Project / Worktree or Bot hierarchy */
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
  /** Session identifiers for jump / read / reply */
  orcaSessionId: string | null
  paneKey: string | null
  terminalId: string | null
  sessionKind: 'chat' | 'terminal' | 'bot-item' | 'todo'
  agentType: string | null
  /** Human-readable context */
  title: string
  lastAsked: string
  lastSaid: string
  note: string
  /** Timing & alerts */
  rawState: AgentRunState
  unreadInOrca: boolean
  strictReview: boolean
  lastActivityAt: number
  enteredBucketAt: number
  snoozedUntil: number | null
  escalated: boolean
  reminderDue: boolean
  /** Bot structured decision */
  decisionEventId?: string | null
  decisionContext?: string | null
  decisionQuestions?: DecisionQuestion[]
  /** Collapsed child workers */
  subagents: SubagentSummary[]
  activeSubagentCount: number
  isBubbledSubagent?: boolean
  /** Custom todo flag */
  todoDone?: boolean
}

export interface CustomTodo {
  id: string
  title: string
  note: string
  hostId: string
  hostName: string
  project: string
  workspaceId: string | null
  botName: string | null
  createdAt: number
  updatedAt: number
  remindAt: number | null
  done: boolean
  doneAt: number | null
}

export interface ItemOverlayRecord {
  /** User's explicit workflow state override */
  mode: 'review' | 'todo' | 'archived'
  /** When true, opening/visiting the session does NOT auto-archive; requires explicit Accept */
  strictReview?: boolean
  /** Previous Orca unread state, used to detect when user opened the workspace directly in Orca */
  lastUnreadInOrca?: boolean
  /** Activity timestamp already acknowledged by user */
  ackedActivityAt: number
  /** When the item entered current attention bucket */
  enteredAt: number
  /** Optional snooze deadline (ms) */
  snoozedUntil: number | null
  /** Optional personal memo */
  note: string
  /** Bucket to return to when snooze expires */
  wakeBucket?: 'decision' | 'review' | 'todo'
}

export interface PersistedState {
  version: 1
  initializedAt: number | null
  overlays: Record<string, ItemOverlayRecord>
  customTodos: CustomTodo[]
  notifiedKeys: Record<string, number>
}

export interface PluginSettings {
  pinSidebar: boolean
  pollIntervalSec: number
  escalationMinutes: number
  notifyOnDecision: boolean
  notifyOnEscalation: boolean
  notifyOnReminderDue: boolean
  notifyOnReview: boolean
  includePairedEnvironments: boolean
  ignoredProjects: string
}

export interface InboxCounts {
  decision: number
  review: number
  todo: number
  working: number
  archived: number
  escalated: number
  due: number
}

export interface ActiveWorkspaceContext {
  workspaceId: string | null
  displayName: string
  branch: string
  project: string | null
  botName: string | null
  hostId: string
  hostName: string
}

export interface InboxSnapshot {
  updatedAt: number
  syncing: boolean
  lastError: string | null
  hosts: HostInfo[]
  items: InboxItem[]
  counts: InboxCounts
  focusedWorkspace: ActiveWorkspaceContext | null
  escalationMinutes: number
  pinSidebar: boolean
}

export interface RawWorkspaceAgent {
  paneKey: string
  orcaSessionId: string | null
  terminalId: string | null
  parentPaneKey: string | null
  state: AgentRunState
  agentType: string
  sessionKind: 'chat' | 'terminal'
  title: string
  prompt: string
  lastAssistantMessage: string
  updatedAt: number
  stateStartedAt: number
}

export interface RawWorkspace {
  workspaceId: string
  identityKey?: string | null
  path?: string | null
  hostId: string
  hostName: string
  environmentSelector?: string
  remoteRuntimeId?: string | null
  repo: string
  displayName: string
  branch: string | null
  unread: boolean
  lastActivityAt: number
  botName: string | null
  botHome: boolean
  agents: RawWorkspaceAgent[]
}

export interface RawBotChat {
  hostId: string
  hostName: string
  environmentSelector?: string
  remoteRuntimeId?: string | null
  botId: string
  botName: string
  botPaused: boolean
  chatId: string
  title: string
  home: boolean
  closed: boolean
  lastActivityAt: number
  lastAsked: string
  lastSaid: string
}

export interface RawBotDecisionItem {
  hostId: string
  hostName: string
  environmentSelector?: string
  remoteRuntimeId?: string | null
  botId: string
  botName: string
  uid: string
  number: number
  title: string
  status: string
  chatId: string
  chatTitle: string
  eventId: string | null
  questionText: string
  questionContext: string | null
  questions: DecisionQuestion[]
  snoozedUntil: number | null
  updatedAt: number
}

export interface RawDiscoveryBundle {
  hosts: HostInfo[]
  workspaces: RawWorkspace[]
  botChats: RawBotChat[]
  botDecisions: RawBotDecisionItem[]
}
