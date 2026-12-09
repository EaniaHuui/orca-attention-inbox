import {
  atom,
  Badge,
  Box,
  Button,
  Callout,
  Checkbox,
  Collapsible,
  EmptyState,
  Heading,
  IconButton,
  Input,
  Markdown,
  plugin,
  RadioGroup,
  read,
  RelativeTime,
  Row,
  Select,
  Separator,
  set,
  Spinner,
  Stack,
  Tab,
  Tabs,
  Text,
  Textarea,
  update,
  type PanelContext
} from 'orca'
import {
  bucketMeta,
  computeSnoozeTimestamp,
  filterInboxItems,
  formatBreadcrumb,
  formatClockLabel,
  groupItemsByOwner,
  shortPreview,
  type SourceFilter,
  type ViewMode
} from './panel-helpers'
import type { DecisionQuestion, InboxBucket, InboxItem, InboxSnapshot } from './types'

const snapshotAtom = atom<InboxSnapshot | null>(null)
const loadingAtom = atom<boolean>(true)
const refreshingAtom = atom<boolean>(false)
const feedbackAtom = atom<{ tone: 'accent' | 'danger' | 'success'; text: string } | null>(null)

// Persisted UI preferences
const viewModeAtom = atom<ViewMode>('viewMode', 'queue', { persist: 'plugin' })
const sourceFilterAtom = atom<SourceFilter>('sourceFilter', 'all', { persist: 'plugin' })
const hostFilterAtom = atom<string>('hostFilter', 'all', { persist: 'plugin' })
const queryAtom = atom<string>('')

// Quick-add custom todo form
const showAddTodoAtom = atom<boolean>(false)
const todoTitleAtom = atom<string>('')
const todoNoteAtom = atom<string>('')
const todoLinkAtom = atom<string>('current')
const todoRemindAtom = atom<string>('none')

// Per-card transient UI states
const expandedFullAtom = atom<Record<string, { loading: boolean; content?: string; error?: string }>>({})
const replyOpenAtom = atom<Record<string, boolean>>({})
const replyDraftAtom = atom<Record<string, string>>({})
const replyBusyAtom = atom<Record<string, boolean>>({})
const snoozeOpenAtom = atom<Record<string, boolean>>({})
const noteOpenAtom = atom<Record<string, boolean>>({})
const noteDraftAtom = atom<Record<string, string>>({})
const decisionSelectionAtom = atom<Record<string, Record<string, string[]>>>({})
const decisionCommentAtom = atom<Record<string, string>>({})

function showFeedback(tone: 'accent' | 'danger' | 'success', text: string): void {
  set(feedbackAtom, { tone, text })
}

async function refreshSnapshot(force = true): Promise<void> {
  set(refreshingAtom, true)
  try {
    const snap = await plugin.request('inbox.snapshot', { refresh: force })
    set(snapshotAtom, snap)
  } catch (err) {
    showFeedback('danger', `刷新失败：${err instanceof Error ? err.message : String(err)}`)
  } finally {
    set(loadingAtom, false)
    set(refreshingAtom, false)
  }
}

async function handleOpen(item: InboxItem): Promise<void> {
  const res = await plugin.request('inbox.open', { itemId: item.id })
  if (!res.ok && res.message) {
    showFeedback('danger', res.message)
  } else {
    set(feedbackAtom, null)
  }
}

async function handleToggleFull(item: InboxItem): Promise<void> {
  const current = read(expandedFullAtom)
  if (current[item.id]) {
    const next = { ...current }
    delete next[item.id]
    set(expandedFullAtom, next)
    return
  }
  set(expandedFullAtom, { ...current, [item.id]: { loading: true } })
  try {
    const res = await plugin.request('inbox.readFull', { itemId: item.id })
    update(expandedFullAtom, (prev) => ({
      ...prev,
      [item.id]: { loading: false, content: res.content }
    }))
  } catch (err) {
    update(expandedFullAtom, (prev) => ({
      ...prev,
      [item.id]: {
        loading: false,
        error: err instanceof Error ? err.message : String(err)
      }
    }))
  }
}

async function handleSendReply(item: InboxItem): Promise<void> {
  const draft = (read(replyDraftAtom)[item.id] || '').trim()
  if (!draft) return
  update(replyBusyAtom, (p) => ({ ...p, [item.id]: true }))
  try {
    const res = await plugin.request('inbox.reply', { itemId: item.id, text: draft })
    if (!res.ok) {
      showFeedback('danger', res.message || '发送失败')
    } else {
      if (res.snapshot) set(snapshotAtom, res.snapshot)
      update(replyDraftAtom, (p) => ({ ...p, [item.id]: '' }))
      update(replyOpenAtom, (p) => ({ ...p, [item.id]: false }))
      showFeedback('success', `已回复「${item.title}」`)
    }
  } catch (err) {
    showFeedback('danger', `回复失败：${err instanceof Error ? err.message : String(err)}`)
  } finally {
    update(replyBusyAtom, (p) => ({ ...p, [item.id]: false }))
  }
}

function getSelectedForQuestion(item: InboxItem, q: DecisionQuestion): string[] {
  const saved = read(decisionSelectionAtom)[item.id]?.[q.prompt]
  if (saved) return saved
  const rec = q.options.find((o) => o.recommended)
  return rec ? [rec.label] : []
}

function setSelectedForQuestion(itemId: string, prompt: string, selected: string[]): void {
  update(decisionSelectionAtom, (prev) => ({
    ...prev,
    [itemId]: {
      ...(prev[itemId] ?? {}),
      [prompt]: selected
    }
  }))
}

async function handleSubmitDecision(item: InboxItem): Promise<void> {
  const questions = item.decisionQuestions ?? []
  const answers = questions.map((q) => ({
    prompt: q.prompt,
    selected: getSelectedForQuestion(item, q)
  }))
  const comment = (read(decisionCommentAtom)[item.id] || '').trim()
  update(replyBusyAtom, (p) => ({ ...p, [item.id]: true }))
  try {
    const res = await plugin.request('inbox.decide', {
      itemId: item.id,
      answers,
      ...(comment ? { comment } : {})
    })
    if (!res.ok) {
      showFeedback('danger', res.message || '提交批复失败')
    } else {
      if (res.snapshot) set(snapshotAtom, res.snapshot)
      update(decisionCommentAtom, (p) => ({ ...p, [item.id]: '' }))
      showFeedback('success', `已批复「${item.title}」`)
    }
  } catch (err) {
    showFeedback('danger', `批复失败：${err instanceof Error ? err.message : String(err)}`)
  } finally {
    update(replyBusyAtom, (p) => ({ ...p, [item.id]: false }))
  }
}

async function handleSetState(
  item: InboxItem,
  action: 'archive' | 'review' | 'todo' | 'snooze' | 'unsnooze',
  snoozeUntil?: number
): Promise<void> {
  const snap = await plugin.request('inbox.setState', {
    itemId: item.id,
    action,
    ...(snoozeUntil !== undefined ? { snoozeUntil } : {})
  })
  set(snapshotAtom, snap)
  if (action === 'snooze') {
    update(snoozeOpenAtom, (p) => ({ ...p, [item.id]: false }))
  }
}

async function handleSaveNote(item: InboxItem): Promise<void> {
  const note = read(noteDraftAtom)[item.id] ?? ''
  const snap = await plugin.request('inbox.setNote', { itemId: item.id, note })
  set(snapshotAtom, snap)
  update(noteOpenAtom, (p) => ({ ...p, [item.id]: false }))
}

async function handleAddTodo(): Promise<void> {
  const title = read(todoTitleAtom).trim()
  if (!title) return
  const snap = read(snapshotAtom)
  const linkMode = read(todoLinkAtom)
  const remindMode = read(todoRemindAtom)
  const focused = snap?.focusedWorkspace ?? null

  const remindAt =
    remindMode === '30m' || remindMode === '2h' || remindMode === 'tomorrow9'
      ? computeSnoozeTimestamp(remindMode)
      : null

  const next = await plugin.request('inbox.todoAdd', {
    title,
    note: read(todoNoteAtom).trim(),
    hostId: linkMode === 'current' && focused ? focused.hostId : 'local',
    hostName: linkMode === 'current' && focused ? focused.hostName : '本机',
    project:
      linkMode === 'current' && focused
        ? focused.botName
          ? `Bot · ${focused.botName}`
          : focused.project || focused.displayName
        : '个人待办',
    workspaceId: linkMode === 'current' && focused ? focused.workspaceId : null,
    botName: linkMode === 'current' && focused ? focused.botName : null,
    remindAt
  })
  set(snapshotAtom, next)
  set(todoTitleAtom, '')
  set(todoNoteAtom, '')
  set(todoRemindAtom, 'none')
  set(showAddTodoAtom, false)
  showFeedback('success', '已加入「📌 我的待办」')
}

async function handleDeleteTodo(item: InboxItem): Promise<void> {
  const snap = await plugin.request('inbox.todoDelete', { todoId: item.id })
  set(snapshotAtom, snap)
}

function DecisionBlock(props: { item: InboxItem }) {
  const { item } = props
  const questions = item.decisionQuestions ?? []
  if (questions.length === 0) return null
  const busy = Boolean(read(replyBusyAtom)[item.id])
  const comment = read(decisionCommentAtom)[item.id] ?? ''

  return (
    <Box direction="column" gap="xs" padding="xs" border="warning" radius="sm" background="muted">
      {questions.map((q) => {
        const selected = getSelectedForQuestion(item, q)
        if (q.multi) {
          return (
            <Stack key={q.prompt} gap="xs">
              <Text size="xs" weight="semibold">
                {q.prompt}
              </Text>
              {q.options.map((opt) => {
                const checked = selected.includes(opt.label)
                return (
                  <Checkbox
                    key={opt.label}
                    label={opt.recommended ? `${opt.label}（推荐）` : opt.label}
                    description={opt.detail}
                    checked={checked}
                    disabled={busy}
                    onChange={(nextChecked) => {
                      const next = nextChecked
                        ? [...selected.filter((s) => s !== opt.label), opt.label]
                        : selected.filter((s) => s !== opt.label)
                      setSelectedForQuestion(item.id, q.prompt, next)
                    }}
                  />
                )
              })}
            </Stack>
          )
        }
        return (
          <RadioGroup
            key={q.prompt}
            label={q.prompt}
            value={selected[0] ?? ''}
            disabled={busy}
            options={q.options.map((opt) => ({
              value: opt.label,
              label: opt.recommended ? `★ ${opt.label}（推荐）` : opt.label,
              description: opt.detail
            }))}
            onChange={(val) => setSelectedForQuestion(item.id, q.prompt, [val])}
          />
        )
      })}
      <Row gap="xs" align="center">
        <Input
          label="补充批复"
          labelHidden
          placeholder="可选：补充一句说明..."
          value={comment}
          disabled={busy}
          onChange={(val) => update(decisionCommentAtom, (p) => ({ ...p, [item.id]: val }))}
          onSubmit={() => handleSubmitDecision(item)}
        />
        <Button
          size="xs"
          tone="warning"
          disabled={busy}
          onPress={() => handleSubmitDecision(item)}
        >
          {busy ? '提交中' : '一键批复'}
        </Button>
      </Row>
    </Box>
  )
}

function InboxCard(props: { item: InboxItem; showHost: boolean }) {
  const { item, showHost } = props
  const fullState = read(expandedFullAtom)[item.id]
  const replyOpen = Boolean(read(replyOpenAtom)[item.id])
  const replyDraft = read(replyDraftAtom)[item.id] ?? ''
  const replyBusy = Boolean(read(replyBusyAtom)[item.id])
  const snoozeOpen = Boolean(read(snoozeOpenAtom)[item.id])
  const noteOpen = Boolean(read(noteOpenAtom)[item.id])
  const noteDraft = read(noteDraftAtom)[item.id] ?? item.note
  const now = Date.now()

  const borderTone = item.escalated || item.reminderDue
    ? 'danger'
    : item.bucket === 'decision'
      ? 'warning'
      : true

  const canJump = Boolean(item.workspaceId || (item.botName && item.botChatId) || item.terminalId)
  const canReply =
    item.sourceKind !== 'custom-todo' &&
    Boolean(item.orcaSessionId || (item.sessionKind === 'terminal' && item.terminalId))

  return (
    <Box direction="column" gap="xs" padding="sm" border={borderTone} radius="md" background="card">
      <Row justify="between" align="center" gap="xs" wrap>
        <Row gap="xs" align="center" wrap>
          <Text size="xs" muted weight="medium">
            {formatBreadcrumb(item, showHost)}
          </Text>
          {item.hostOffline ? <Badge tone="neutral">离线</Badge> : null}
          {item.escalated ? <Badge tone="danger">已超时</Badge> : null}
          {item.reminderDue ? <Badge tone="danger">提醒到点</Badge> : null}
          {item.isBubbledSubagent ? <Badge tone="danger">子任务阻塞</Badge> : null}
          {item.snoozedUntil && item.snoozedUntil > now ? (
            <Badge tone="warning">延后至 {formatClockLabel(item.snoozedUntil)}</Badge>
          ) : null}
          {item.subagents.length > 0 ? (
            <Badge tone="accent">
              {item.activeSubagentCount > 0
                ? `等 ${item.activeSubagentCount}/${item.subagents.length} 子任务`
                : `含 ${item.subagents.length} 子任务`}
            </Badge>
          ) : null}
        </Row>
        {item.lastActivityAt > 0 ? (
          <RelativeTime
            at={item.bucket === 'decision' ? item.enteredBucketAt : item.lastActivityAt}
            muted
            tone={item.escalated ? 'danger' : undefined}
          />
        ) : null}
      </Row>

      <Text size="sm" weight="semibold" truncate>
        {shortPreview(item.title, 72)}
      </Text>

      {item.lastAsked ? (
        <Text size="xs" muted truncate>
          你问：{shortPreview(item.lastAsked, 110)}
        </Text>
      ) : null}

      {item.lastSaid ? (
        <Text size="xs">
          回复：{shortPreview(item.lastSaid, 150)}
        </Text>
      ) : null}

      {item.note ? (
        <Text size="xs" tone="accent">
          📝 备忘：{item.note}
        </Text>
      ) : null}

      {item.sourceKind === 'bot-decision' && (item.decisionQuestions?.length ?? 0) > 0 ? (
        <DecisionBlock item={item} />
      ) : null}

      {fullState ? (
        <Box direction="column" gap="xs" padding="xs" border radius="sm" background="muted">
          {fullState.loading ? (
            <Spinner label="正在加载完整回复..." />
          ) : fullState.error ? (
            <Text size="xs" tone="danger">
              加载失败：{fullState.error}
            </Text>
          ) : (
            <Markdown content={fullState.content || '（空）'} />
          )}
        </Box>
      ) : null}

      {replyOpen ? (
        <Stack gap="xs">
          <Textarea
            label="回复内容"
            labelHidden
            rows={2}
            placeholder="直接回复给该会话，发送后自动切回进行中..."
            value={replyDraft}
            disabled={replyBusy}
            onChange={(val) => update(replyDraftAtom, (p) => ({ ...p, [item.id]: val }))}
            onSubmit={() => handleSendReply(item)}
          />
          <Row gap="xs" justify="end">
            <Button
              size="xs"
              variant="ghost"
              onPress={() => update(replyOpenAtom, (p) => ({ ...p, [item.id]: false }))}
            >
              取消
            </Button>
            <Button
              size="xs"
              tone="accent"
              disabled={replyBusy || !replyDraft.trim()}
              onPress={() => handleSendReply(item)}
            >
              {replyBusy ? '发送中...' : '发送回复'}
            </Button>
          </Row>
        </Stack>
      ) : null}

      {noteOpen ? (
        <Row gap="xs" align="center">
          <Input
            label="个人备忘"
            labelHidden
            placeholder="写一句备忘（例如：等接口部署完再验）"
            value={noteDraft}
            onChange={(val) => update(noteDraftAtom, (p) => ({ ...p, [item.id]: val }))}
            onSubmit={() => handleSaveNote(item)}
          />
          <Button size="xs" tone="accent" onPress={() => handleSaveNote(item)}>
            保存
          </Button>
          <Button
            size="xs"
            variant="ghost"
            onPress={() => update(noteOpenAtom, (p) => ({ ...p, [item.id]: false }))}
          >
            取消
          </Button>
        </Row>
      ) : null}

      {snoozeOpen ? (
        <Row gap="xs" wrap>
          <Button
            size="xs"
            variant="outline"
            onPress={() => handleSetState(item, 'snooze', computeSnoozeTimestamp('30m'))}
          >
            30分钟后
          </Button>
          <Button
            size="xs"
            variant="outline"
            onPress={() => handleSetState(item, 'snooze', computeSnoozeTimestamp('2h'))}
          >
            2小时后
          </Button>
          <Button
            size="xs"
            variant="outline"
            onPress={() => handleSetState(item, 'snooze', computeSnoozeTimestamp('tomorrow9'))}
          >
            明天 09:00
          </Button>
          {item.snoozedUntil ? (
            <Button size="xs" variant="ghost" onPress={() => handleSetState(item, 'unsnooze')}>
              取消延后
            </Button>
          ) : null}
        </Row>
      ) : null}

      <Row gap="xs" wrap align="center">
        {canJump ? (
          <Button size="xs" variant="solid" tone="accent" onPress={() => handleOpen(item)}>
            直达
          </Button>
        ) : null}

        {item.sourceKind !== 'custom-todo' ? (
          <Button size="xs" variant="outline" onPress={() => handleToggleFull(item)}>
            {fullState ? '收起全文' : '看全文'}
          </Button>
        ) : null}

        {canReply ? (
          <Button
            size="xs"
            variant="outline"
            onPress={() =>
              update(replyOpenAtom, (p) => ({ ...p, [item.id]: !p[item.id] }))
            }
          >
            回复
          </Button>
        ) : null}

        {item.bucket !== 'archived' && item.bucket !== 'working' ? (
          <Button
            size="xs"
            variant="ghost"
            tone="success"
            onPress={() => handleSetState(item, 'archive')}
          >
            {item.sourceKind === 'custom-todo' ? '完成' : '验收归档'}
          </Button>
        ) : null}

        {item.bucket === 'archived' ? (
          <Button
            size="xs"
            variant="ghost"
            tone="accent"
            onPress={() =>
              handleSetState(item, item.sourceKind === 'custom-todo' ? 'todo' : 'review')
            }
          >
            恢复
          </Button>
        ) : null}

        {item.bucket === 'review' || item.bucket === 'decision' ? (
          <Button
            size="xs"
            variant="ghost"
            onPress={() => handleSetState(item, 'todo')}
          >
            转待办
          </Button>
        ) : null}

        {item.bucket !== 'archived' && item.bucket !== 'working' ? (
          <Button
            size="xs"
            variant="ghost"
            onPress={() =>
              update(snoozeOpenAtom, (p) => ({ ...p, [item.id]: !p[item.id] }))
            }
          >
            稍后提醒
          </Button>
        ) : null}

        <Button
          size="xs"
          variant="ghost"
          onPress={() => {
            update(noteDraftAtom, (p) => ({ ...p, [item.id]: item.note }))
            update(noteOpenAtom, (p) => ({ ...p, [item.id]: !p[item.id] }))
          }}
        >
          备忘
        </Button>

        {item.sourceKind === 'custom-todo' ? (
          <Button
            size="xs"
            variant="ghost"
            tone="danger"
            onPress={() => handleDeleteTodo(item)}
          >
            删除
          </Button>
        ) : null}
      </Row>
    </Box>
  )
}

function BucketSection(props: {
  bucket: InboxBucket
  items: InboxItem[]
  showHost: boolean
  defaultOpen: boolean
}) {
  const { bucket, items, showHost, defaultOpen } = props
  if (items.length === 0) return null
  const meta = bucketMeta(bucket)
  return (
    <Collapsible
      title={`${meta.title}（${items.length}）`}
      defaultOpen={defaultOpen}
    >
      <Stack gap="xs">
        {items.map((item) => (
          <InboxCard key={item.id} item={item} showHost={showHost} />
        ))}
      </Stack>
    </Collapsible>
  )
}

export function setup(ctx: PanelContext): void {
  ctx.subscriptions.push(
    plugin.on('inbox.updated', (snap) => {
      set(snapshotAtom, snap)
      set(loadingAtom, false)
    })
  )
  void refreshSnapshot(true)
}

export default function Panel() {
  const snap = read(snapshotAtom)
  const loading = read(loadingAtom)
  const refreshing = read(refreshingAtom)
  const feedback = read(feedbackAtom)
  const viewMode = read(viewModeAtom)
  const sourceFilter = read(sourceFilterAtom)
  const hostFilter = read(hostFilterAtom)
  const query = read(queryAtom)
  const showAddTodo = read(showAddTodoAtom)

  const hosts = snap?.hosts ?? []
  const showHost = hosts.length > 1
  const offlineHosts = hosts.filter((h) => h.status === 'offline')
  const filtered = snap
    ? filterInboxItems(snap.items, { query, source: sourceFilter, hostId: hostFilter })
    : []

  const byBucket = (b: InboxBucket) => filtered.filter((i) => i.bucket === b)
  const decisions = byBucket('decision')
  const reviews = byBucket('review')
  const todos = byBucket('todo')
  const working = byBucket('working')
  const archived = byBucket('archived')
  const groups = groupItemsByOwner(filtered)

  const hostOptions = [
    { value: 'all', label: `全部机器（${hosts.length || 1}）` },
    ...hosts.map((h) => ({
      value: h.id,
      label: h.status === 'offline' ? `${h.name}（离线）` : h.name
    }))
  ]

  return (
    <Stack gap="sm">
      <Row justify="between" align="center" gap="xs">
        <Heading level={2}>专注收件箱</Heading>
        <Row gap="xs" align="center">
          <Button
            size="xs"
            variant={showAddTodo ? 'solid' : 'outline'}
            tone="accent"
            icon="add"
            onPress={() => set(showAddTodoAtom, !showAddTodo)}
          >
            记待办
          </Button>
          <IconButton
            icon="refresh"
            label="立即刷新"
            tooltip="立即刷新全部机器、Worktree 与 Bot"
            size="xs"
            variant="ghost"
            disabled={refreshing}
            onPress={() => refreshSnapshot(true)}
          />
        </Row>
      </Row>

      {snap ? (
        <Row gap="xs" wrap align="center">
          <Badge tone={snap.counts.escalated > 0 ? 'danger' : snap.counts.decision > 0 ? 'warning' : 'neutral'}>
            拍板 {snap.counts.decision}
          </Badge>
          <Badge tone={snap.counts.review > 0 ? 'warning' : 'neutral'}>
            待验 {snap.counts.review}
          </Badge>
          <Badge tone={snap.counts.due > 0 ? 'danger' : snap.counts.todo > 0 ? 'accent' : 'neutral'}>
            待办 {snap.counts.todo}
          </Badge>
          <Badge tone="neutral">运行 {snap.counts.working}</Badge>
          {snap.updatedAt > 0 ? <RelativeTime at={snap.updatedAt} muted /> : null}
        </Row>
      ) : null}

      {feedback ? (
        <Callout tone={feedback.tone} title={feedback.text}>
          <Button size="xs" variant="ghost" onPress={() => set(feedbackAtom, null)}>
            知道了
          </Button>
        </Callout>
      ) : null}

      {snap?.lastError ? (
        <Callout tone="warning" title="部分数据源同步异常" icon="warning">
          <Text size="xs">{snap.lastError}</Text>
        </Callout>
      ) : null}

      {showAddTodo ? (
        <Box direction="column" gap="xs" padding="sm" border="accent" radius="md" background="muted">
          <Text size="xs" weight="semibold">
            新建自由待办
          </Text>
          <Input
            label="待办内容"
            labelHidden
            placeholder="记一件怕忘的事（例如：检查接口日志或回归用例）"
            value={read(todoTitleAtom)}
            onChange={(v) => set(todoTitleAtom, v)}
            onSubmit={() => handleAddTodo()}
          />
          <Input
            label="备注"
            labelHidden
            placeholder="补充上下文或下一步（可选）"
            value={read(todoNoteAtom)}
            onChange={(v) => set(todoNoteAtom, v)}
          />
          <Row gap="xs" wrap>
            <Select
              label="关联范围"
              labelHidden
              value={read(todoLinkAtom)}
              options={[
                {
                  value: 'current',
                  label: snap?.focusedWorkspace
                    ? `关联当前：${snap.focusedWorkspace.botName ? `Bot·${snap.focusedWorkspace.botName}` : snap.focusedWorkspace.project || snap.focusedWorkspace.displayName}`
                    : '关联当前工作区'
                },
                { value: 'none', label: '不关联（个人待办）' }
              ]}
              onChange={(v) => set(todoLinkAtom, v)}
            />
            <Select
              label="提醒时间"
              labelHidden
              value={read(todoRemindAtom)}
              options={[
                { value: 'none', label: '不设提醒' },
                { value: '30m', label: '30 分钟后提醒' },
                { value: '2h', label: '2 小时后提醒' },
                { value: 'tomorrow9', label: '明天 09:00 提醒' }
              ]}
              onChange={(v) => set(todoRemindAtom, v)}
            />
          </Row>
          <Row gap="xs" justify="end">
            <Button size="xs" variant="ghost" onPress={() => set(showAddTodoAtom, false)}>
              取消
            </Button>
            <Button
              size="xs"
              tone="accent"
              disabled={!read(todoTitleAtom).trim()}
              onPress={() => handleAddTodo()}
            >
              保存待办
            </Button>
          </Row>
        </Box>
      ) : null}

      <Stack gap="xs">
        <Input
          label="搜索"
          labelHidden
          type="search"
          placeholder="搜项目、Worktree、Bot、机器、提问或回复..."
          value={query}
          onChange={(v) => set(queryAtom, v)}
        />
        <Row gap="xs" wrap>
          <Select
            label="来源筛选"
            labelHidden
            value={sourceFilter}
            options={[
              { value: 'all', label: '全部来源' },
              { value: 'projects', label: '仅项目 & Worktree' },
              { value: 'bots', label: '仅 Bot & 决策' },
              { value: 'todos', label: '仅我的待办' }
            ]}
            onChange={(v) => set(sourceFilterAtom, v as SourceFilter)}
          />
          {hosts.length > 1 ? (
            <Select
              label="机器筛选"
              labelHidden
              value={hostFilter}
              options={hostOptions}
              onChange={(v) => set(hostFilterAtom, v)}
            />
          ) : null}
        </Row>
        {offlineHosts.length > 0 ? (
          <Text size="xs" muted>
            离线主机（已静默忽略）：{offlineHosts.map((h) => h.name).join('、')}
          </Text>
        ) : null}
      </Stack>

      <Separator />

      {loading && !snap ? (
        <Spinner label="正在聚合跨机器项目、Worktree 与 Bot 会话..." />
      ) : (
        <Tabs
          label="视图切换"
          value={viewMode}
          onChange={(v) => set(viewModeAtom, v as ViewMode)}
        >
          <Tab value="queue" label="按行动队列" icon="bell">
            {viewMode === 'queue' ? (
              <Stack gap="sm">
                {decisions.length === 0 &&
                reviews.length === 0 &&
                todos.length === 0 &&
                working.length === 0 ? (
                  <EmptyState
                    icon="check"
                    title="当前全部清空"
                    description="没有待拍板、待验收或进行中的事项，可以专心推进下一件事。"
                  />
                ) : null}
                <BucketSection bucket="decision" items={decisions} showHost={showHost} defaultOpen />
                <BucketSection bucket="review" items={reviews} showHost={showHost} defaultOpen />
                <BucketSection bucket="todo" items={todos} showHost={showHost} defaultOpen />
                <BucketSection bucket="working" items={working} showHost={showHost} defaultOpen={false} />
                <BucketSection bucket="archived" items={archived} showHost={showHost} defaultOpen={false} />
              </Stack>
            ) : null}
          </Tab>

          <Tab value="grouped" label="按项目 / Bot 分组" icon="layers">
            {viewMode === 'grouped' ? (
              <Stack gap="sm">
                {groups.length === 0 ? (
                  <EmptyState
                    icon="folder"
                    title="暂无活跃项目或 Bot"
                    description="当前筛选条件下没有未归档的会话或待办。"
                  />
                ) : (
                  groups.map((g) => {
                    const summaryParts: string[] = []
                    if (g.decisionCount > 0) summaryParts.push(`拍板 ${g.decisionCount}`)
                    if (g.reviewCount > 0) summaryParts.push(`待验 ${g.reviewCount}`)
                    if (g.todoCount > 0) summaryParts.push(`待办 ${g.todoCount}`)
                    if (g.workingCount > 0) summaryParts.push(`运行 ${g.workingCount}`)
                    const groupTitle = showHost ? `[${g.hostName}] ${g.project}` : g.project
                    return (
                      <Collapsible
                        key={g.key}
                        title={groupTitle}
                        description={summaryParts.join(' · ') || `${g.items.length} 条`}
                        defaultOpen={g.decisionCount > 0 || g.reviewCount > 0}
                      >
                        <Stack gap="xs">
                          {g.items.map((item) => (
                            <InboxCard key={item.id} item={item} showHost={false} />
                          ))}
                        </Stack>
                      </Collapsible>
                    )
                  })
                )}
                <BucketSection bucket="archived" items={archived} showHost={showHost} defaultOpen={false} />
              </Stack>
            ) : null}
          </Tab>
        </Tabs>
      )}
    </Stack>
  )
}
